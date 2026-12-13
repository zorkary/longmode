/**
 * Demand-loaded, independently SHA-256-verified chunked disk with bounded LRU
 * cache, request coalescing, sequential read-ahead, retry/backoff, and
 * race-safe cancellation across pause/reset/dispose.
 *
 * Implements the same synchronous sector interface as CowDisk plus an async
 * `'pending'` return on base-chunk cache miss so IdeChannel can hold ATA SR_BSY
 * cleanly while the Worker fetches and verifies the missing chunk without
 * spinning CPU or corrupting state on late/cancelled arrivals.
 *
 * Security invariants:
 * - Every fetched chunk is decompressed via browser-native DecompressionStream
 *   and verified against its pinned SHA-256 hash in the manifest before use.
 * - Base disk is strictly immutable; all guest writes go to an in-memory CoW
 *   sector overlay that always takes priority over cached or uncached base chunks.
 * - Zero host filesystem access, zero third-party deps, zero WebAssembly.
 */

import { maybeGunzip } from '../snapshot.js';

const SECTOR_SIZE = 512;
const MAX_CHUNK_BYTES = 128 * 1024; // v1 packer size
const MAX_CHUNKS = 10000; // c0000 through c9999

function validateManifest(manifest) {
  const { chunkSize, chunkCount, sectorCount, chunks } = manifest;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < SECTOR_SIZE ||
      chunkSize > MAX_CHUNK_BYTES || chunkSize % SECTOR_SIZE !== 0) {
    throw new Error(`Invalid manifest chunkSize: ${chunkSize}`);
  }
  if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS ||
      chunkCount !== chunks.length || !Number.isSafeInteger(sectorCount) ||
      sectorCount !== chunkCount * (chunkSize / SECTOR_SIZE)) {
    throw new Error('Invalid manifest chunkCount or sectorCount');
  }
  let zeroCount = 0;
  let totalGzipBytes = 0;
  for (let i = 0; i < chunkCount; i++) {
    const meta = chunks[i];
    if (!meta || meta.index !== i || typeof meta.zero !== 'boolean' ||
        (meta.rawBytes !== undefined && meta.rawBytes !== chunkSize)) {
      throw new Error(`Invalid manifest chunk at index ${i}`);
    }
    if (meta.zero) {
      if (meta.file !== undefined || meta.sha256 !== undefined || meta.gzipBytes !== undefined) {
        throw new Error(`Conflicting zero chunk metadata at index ${i}`);
      }
      zeroCount++;
      continue;
    }
    if (meta.file !== `c${String(i).padStart(4, '0')}.bin.gz` ||
        typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256)) {
      throw new Error(`Invalid manifest filename or SHA-256 at index ${i}`);
    }
    // Allow gzip overhead on incompressible chunks, including small fixtures.
    if (meta.gzipBytes !== undefined || manifest.totalGzipBytes !== undefined) {
      if (!Number.isSafeInteger(meta.gzipBytes) || meta.gzipBytes < 18 || meta.gzipBytes > chunkSize * 2) {
        throw new Error(`Invalid manifest gzipBytes at index ${i}`);
      }
      totalGzipBytes += meta.gzipBytes;
    }
  }
  const expected = {
    sectorSize: SECTOR_SIZE,
    sectorsPerChunk: chunkSize / SECTOR_SIZE,
    rawBytes: chunkSize * chunkCount,
    zeroChunkCount: zeroCount,
    nonzeroChunkCount: chunkCount - zeroCount,
    totalGzipBytes,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== undefined && manifest[key] !== value) {
      throw new Error(`Inconsistent manifest ${key}`);
    }
  }
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export class ChunkIntegrityError extends Error {
  constructor(message, { chunkIndex, expectedSha256, actualSha256 } = {}) {
    super(message);
    this.name = 'ChunkIntegrityError';
    this.chunkIndex = chunkIndex;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

async function readChunkResponse(resp, meta, chunkSize) {
  const reader = resp.body?.getReader();
  if (!reader) throw new ChunkIntegrityError('Missing chunk body', { chunkIndex: meta.index });
  const limit = meta.gzipBytes ?? chunkSize * 2;
  const overflow = () => new ChunkIntegrityError(
    `Chunk ${meta.index} size exceeds limit (${limit} bytes)`, { chunkIndex: meta.index },
  );
  try {
    const length = resp.headers?.get('content-length');
    if (length != null && (!/^\d+$/.test(length) || Number(length) > limit)) throw overflow();
    const bytes = new Uint8Array(limit);
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, offset);
      if (value.byteLength > limit - offset) throw overflow();
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export class ChunkedCowDisk {
  /**
   * @param {object} opts
   * @param {object} opts.manifest Parsed snapshots/disk-chunks/manifest.json
   * @param {string} [opts.baseUrl] Base URL directory for chunk files (browser default)
   * @param {(chunkMeta: object, signal: AbortSignal) => Promise<Uint8Array>} [opts.fetchChunk]
   * @param {number} [opts.maxCacheBytes] Bounded LRU cache budget (default 16 MiB)
   * @param {number} [opts.maxRetries] Transient network retry count (default 2)
   * @param {number} [opts.retryBaseMs] Initial retry backoff in ms (default 150)
   * @param {number} [opts.readAhead] Sequential chunks to prefetch ahead (default 1)
   */
  constructor({
    manifest,
    baseUrl = '/snapshots/disk-chunks',
    fetchChunk = null,
    maxCacheBytes = 16 * 1024 * 1024,
    maxRetries = 2,
    retryBaseMs = 150,
    readAhead = 1,
  }) {
    if (!manifest || manifest.formatVersion !== 1 || !Array.isArray(manifest.chunks)) {
      throw new Error('ChunkedCowDisk requires a valid formatVersion 1 chunk manifest');
    }
    validateManifest(manifest);

    this.manifest = manifest;
    this.chunkSize = manifest.chunkSize;
    this.sectorsPerChunk = this.chunkSize / SECTOR_SIZE;
    this.sectorCount = manifest.sectorCount;
    this.chunkCount = manifest.chunkCount;
    this.chunksMeta = manifest.chunks.map((meta) => Object.freeze({ ...meta }));
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.maxCacheChunks = Math.max(2, Math.floor(maxCacheBytes / this.chunkSize));
    this.maxRetries = Math.max(0, maxRetries | 0);
    this.retryBaseMs = Math.max(1, retryBaseMs | 0);
    this.readAhead = Math.max(0, Math.min(4, readAhead | 0));

    this._fetchChunkFn = fetchChunk || (async (meta, signal) => {
      const resp = await fetch(`${this.baseUrl}/${meta.file}`, { signal, credentials: 'omit', mode: 'same-origin', redirect: 'error' });
      if (!resp.ok) {
        resp.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${resp.status} fetching disk chunk ${meta.file}`);
      }
      return readChunkResponse(resp, meta, this.chunkSize);
    });

    // CoW sector overlay: Map<lba, Uint8Array(512)>
    this.overlay = new Map();
    // Bounded LRU cache of verified raw chunks: Map<chunkIndex, Uint8Array(chunkSize)>
    this.cache = new Map();
    // In-flight request coalescing map: Map<chunkIndex, { promise, controller, gen }>
    this.inFlight = new Map();

    this.generation = 1;
    this.disposed = false;
    this._lastReadChunk = -1;

    // Telemetry
    this.readCount = 0;
    this.writeCount = 0;
    this.chunksFetched = 0;
    this.bytesFetched = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.zeroHits = 0;
    this.coalescedHits = 0;
    this.readAheadStarted = 0;
    this.evictions = 0;
    this.retries = 0;
  }

  chunkIndexForLba(lba) {
    return Math.floor(lba / this.sectorsPerChunk);
  }

  get dirtySectorCount() {
    return this.overlay.size;
  }

  get cachedBytes() {
    return this.cache.size * this.chunkSize;
  }

  /**
   * Attempt synchronous sector read.
   * Returns:
   * - true: sector written into outBuf
   * - false: LBA out of range
   * - 'pending': base chunk is not yet in LRU cache; caller must await ensureChunk(chunkIndexForLba(lba))
   */
  readSector(lba, outBuf) {
    if (!Number.isSafeInteger(lba) || lba < 0 || lba >= this.sectorCount) return false;

    // CoW overlay always takes priority over cached or uncached base chunks!
    const dirty = this.overlay.get(lba);
    if (dirty) {
      this.readCount++;
      outBuf.set(dirty);
      return true;
    }

    const chunkIdx = Math.floor(lba / this.sectorsPerChunk);
    const meta = this.chunksMeta[chunkIdx];
    if (!meta) return false;

    if (meta.zero) {
      this.readCount++;
      this.zeroHits++;
      outBuf.fill(0, 0, SECTOR_SIZE);
      return true;
    }

    const chunk = this.cache.get(chunkIdx);
    if (chunk) {
      // Refresh LRU ordering (Map preserves insertion order)
      this.cache.delete(chunkIdx);
      this.cache.set(chunkIdx, chunk);
      const secOff = (lba - chunkIdx * this.sectorsPerChunk) * SECTOR_SIZE;
      outBuf.set(chunk.subarray(secOff, secOff + SECTOR_SIZE));
      this.readCount++;
      this.cacheHits++;

      // Trigger non-blocking sequential read-ahead when crossing into a new sequential chunk
      if (this.readAhead > 0 && chunkIdx !== this._lastReadChunk) {
        const isSeq = this._lastReadChunk >= 0 && chunkIdx === this._lastReadChunk + 1;
        this._lastReadChunk = chunkIdx;
        if (isSeq) this._scheduleReadAhead(chunkIdx);
      }
      return true;
    }

    this.cacheMisses++;
    return 'pending';
  }

  writeSector(lba, inBuf) {
    if (!Number.isSafeInteger(lba) || lba < 0 || lba >= this.sectorCount) return false;
    this.writeCount++;
    let slot = this.overlay.get(lba);
    if (!slot) {
      slot = new Uint8Array(SECTOR_SIZE);
      this.overlay.set(lba, slot);
    }
    slot.set(inBuf.subarray(0, SECTOR_SIZE));
    return true;
  }

  _putCache(chunkIdx, rawBytes) {
    if (this.cache.has(chunkIdx)) {
      this.cache.delete(chunkIdx);
    }
    this.cache.set(chunkIdx, rawBytes);
    while (this.cache.size > this.maxCacheChunks) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
      this.evictions++;
    }
  }

  _scheduleReadAhead(afterChunkIdx) {
    if (this.disposed) return;
    for (let k = 1; k <= this.readAhead; k++) {
      const nextIdx = afterChunkIdx + k;
      if (nextIdx >= this.chunkCount) break;
      const meta = this.chunksMeta[nextIdx];
      if (!meta || meta.zero) continue;
      if (this.cache.has(nextIdx) || this.inFlight.has(nextIdx)) continue;
      this.readAheadStarted++;
      this.ensureChunk(nextIdx, { isReadAhead: true }).catch(() => {
        // Speculative read-ahead errors are non-fatal; foreground read will retry if ever needed.
      });
    }
  }

  /**
   * Fetch, decompress, SHA-256-verify, and cache a single chunk with request
   * coalescing, transient retry/backoff, and generation-guarded cancellation.
   */
  ensureChunk(chunkIdx, { isReadAhead = false } = {}) {
    if (this.disposed) {
      return Promise.reject(new Error('ChunkedCowDisk disposed'));
    }
    const meta = this.chunksMeta[chunkIdx];
    if (!Number.isSafeInteger(chunkIdx) || chunkIdx < 0 || chunkIdx >= this.chunkCount || !meta) {
      return Promise.reject(new Error(`Chunk index out of range: ${chunkIdx}`));
    }
    if (meta.zero) {
      return Promise.resolve(null);
    }
    const cached = this.cache.get(chunkIdx);
    if (cached) {
      this.cache.delete(chunkIdx);
      this.cache.set(chunkIdx, cached);
      return Promise.resolve(cached);
    }

    const existing = this.inFlight.get(chunkIdx);
    if (existing && existing.gen === this.generation) {
      if (!isReadAhead) this.coalescedHits++;
      return existing.promise;
    }

    const gen = this.generation;
    const controller = new AbortController();

    const promise = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (this.disposed || gen !== this.generation || controller.signal.aborted) {
          const abortErr = new Error('Disk chunk fetch cancelled');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        if (attempt > 0) {
          this.retries++;
          const waitMs = this.retryBaseMs * (1 << (attempt - 1));
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, waitMs);
            const onAbort = () => {
              clearTimeout(timer);
              const e = new Error('Disk chunk fetch cancelled');
              e.name = 'AbortError';
              reject(e);
            };
            if (controller.signal.aborted) {
              onAbort();
              return;
            }
            controller.signal.addEventListener('abort', onAbort, { once: true });
          });
        }

        try {
          const fetched = await this._fetchChunkFn(meta, controller.signal);
          if (this.disposed || gen !== this.generation || controller.signal.aborted) {
            const abortErr = new Error('Disk chunk fetch cancelled');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          if (!(fetched instanceof Uint8Array || fetched instanceof ArrayBuffer) ||
              fetched.byteLength > this.chunkSize * 2 || !fetched.byteLength) {
            throw new ChunkIntegrityError(`Chunk ${chunkIdx} invalid input size`, { chunkIndex: chunkIdx });
          }
          const fetchedU8 = fetched instanceof Uint8Array ? fetched : new Uint8Array(fetched);
          if (meta.gzipBytes !== undefined && fetchedU8[0] === 0x1f && fetchedU8[1] === 0x8b &&
              fetchedU8.byteLength !== meta.gzipBytes) {
            throw new ChunkIntegrityError(`Chunk ${chunkIdx} gzip size mismatch`, { chunkIndex: chunkIdx });
          }
          let raw;
          try {
            raw = await maybeGunzip(fetchedU8, {
              expectedBytes: this.chunkSize,
              maxBytes: this.chunkSize,
              signal: controller.signal,
            });
          } catch (gzErr) {
            if (gzErr?.code === 'ERR_DECOMPRESS_SIZE') {
              throw new ChunkIntegrityError(
                `Chunk ${chunkIdx} size mismatch: ${gzErr.message}`,
                { chunkIndex: chunkIdx },
              );
            }
            throw gzErr;
          }
          if (raw.byteLength !== this.chunkSize) {
            throw new ChunkIntegrityError(
              `Chunk ${chunkIdx} size mismatch: expected ${this.chunkSize}, got ${raw.byteLength}`,
              { chunkIndex: chunkIdx },
            );
          }
          const actualSha256 = await sha256Hex(raw);
          if (actualSha256 !== meta.sha256) {
            throw new ChunkIntegrityError(
              `Chunk ${chunkIdx} SHA-256 mismatch: expected ${meta.sha256}, got ${actualSha256}`,
              { chunkIndex: chunkIdx, expectedSha256: meta.sha256, actualSha256 },
            );
          }

          // Final race check right before mutating cache!
          if (this.disposed || gen !== this.generation || controller.signal.aborted) {
            const abortErr = new Error('Disk chunk fetch cancelled');
            abortErr.name = 'AbortError';
            throw abortErr;
          }

          this._putCache(chunkIdx, raw);
          this.chunksFetched++;
          this.bytesFetched += fetchedU8.byteLength;

          if (!isReadAhead) {
            this._lastReadChunk = chunkIdx;
            if (this.readAhead > 0) this._scheduleReadAhead(chunkIdx);
          }
          return raw;
        } catch (err) {
          lastErr = err;
          if (
            err instanceof ChunkIntegrityError ||
            err?.name === 'AbortError' ||
            this.disposed ||
            gen !== this.generation ||
            controller.signal.aborted
          ) {
            throw err;
          }
        }
      }
      throw lastErr;
    })().finally(() => {
      const cur = this.inFlight.get(chunkIdx);
      if (cur && cur.promise === promise) {
        this.inFlight.delete(chunkIdx);
      }
    });

    this.inFlight.set(chunkIdx, { promise, controller, gen });
    return promise;
  }

  cancelPending() {
    this.generation = ((this.generation + 1) >>> 0) || 1;
    for (const entry of this.inFlight.values()) {
      try { entry.controller.abort(); } catch {}
    }
    this.inFlight.clear();
  }

  resetOverlay() {
    this.overlay.clear();
    this.cancelPending();
    this._lastReadChunk = -1;
  }

  dispose() {
    this.disposed = true;
    this.cancelPending();
    this.overlay.clear();
    this.cache.clear();
  }

  getStats() {
    return {
      mode: 'chunked',
      chunksFetched: this.chunksFetched,
      bytesFetched: this.bytesFetched,
      cachedChunks: this.cache.size,
      cachedBytes: this.cachedBytes,
      maxCacheChunks: this.maxCacheChunks,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      zeroHits: this.zeroHits,
      coalescedHits: this.coalescedHits,
      readAheadStarted: this.readAheadStarted,
      evictions: this.evictions,
      retries: this.retries,
      dirtySectors: this.overlay.size,
      inFlight: this.inFlight.size,
    };
  }
}
