/**
 * Versioned TempleOS snapshot parser, validator, and browser/Node restorer.
 *
 * Binary format (TOSNAP v1):
 *   [0..3]   ASCII magic "TOSN"
 *   [4..7]   uint32 LE formatVersion (must equal 1)
 *   [8..11]  uint32 LE headerJsonByteLength
 *   [12..12+hdrLen-1] UTF-8 JSON header (CPU state, devices, integrity hash)
 *   [12+hdrLen..]     Sparse deduplicated RAM payload:
 *     uint32 LE uniquePageCount
 *     uint32 LE mappingCount
 *     uniquePageCount * 4096 bytes of unique 4 KiB pages
 *     mappingCount * 8 bytes of (pageIndex: uint32 LE, uniqueId: uint32 LE)
 *
 * Zero third-party dependencies, zero WebAssembly.
 * Uses browser-native DecompressionStream('gzip') and SubtleCrypto SHA-256
 * (both also built into Node.js >= 18).
 */

export const SNAPSHOT_MAGIC = 0x4e534f54; // 'TOSN' little-endian
export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_PAGED_VERSION = 2;
export const SNAPSHOT_PAGE_SIZE = 4096;
const GROUP_PAGES = 32;
const MAX_RAM_BYTES = 512 * 1024 * 1024;
const MAX_HEADER_BYTES = 2 * 1024 * 1024; // Includes up to 4096 cold group descriptors.

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

const DEFAULT_MAX_GUNZIP_BYTES = 600 * 1024 * 1024;

function makeAbortError() {
  const err = new Error('Decompression aborted');
  err.name = 'AbortError';
  return err;
}

function makeSizeError(message) {
  const err = new Error(message);
  err.code = 'ERR_DECOMPRESS_SIZE';
  return err;
}

function validateLimits(expectedBytes, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > DEFAULT_MAX_GUNZIP_BYTES) {
    throw makeSizeError('Invalid decompression limit: maxBytes');
  }
  if (expectedBytes !== null &&
      (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > maxBytes)) {
    throw makeSizeError('Invalid expectedBytes: must be within decompression limit');
  }
}

function inputView(bytes) {
  if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) ||
      bytes.byteLength > DEFAULT_MAX_GUNZIP_BYTES) {
    throw makeSizeError('Invalid or oversized input buffer');
  }
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Stream-decompress a gzip Uint8Array into a bounded output buffer using native
 * DecompressionStream('gzip'), avoiding duplicate chunks[] + join copies.
 */
export async function gunzipBytes(
  gzBytes,
  { expectedBytes = null, maxBytes = DEFAULT_MAX_GUNZIP_BYTES, signal = null } = {},
) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime');
  }
  if (signal?.aborted) {
    throw makeAbortError();
  }
  validateLimits(expectedBytes, maxBytes);
  const src = inputView(gzBytes);
  const limit = expectedBytes ?? maxBytes;

  const safeHintCap = Math.min(limit, Math.max(262_144, src.byteLength * 32));
  let initialCap;
  if (expectedBytes !== null) {
    initialCap = safeHintCap;
  } else {
    let hint = 0;
    if (src.byteLength >= 18) {
      hint = (
        src[src.byteLength - 4] |
        (src[src.byteLength - 3] << 8) |
        (src[src.byteLength - 2] << 16) |
        (src[src.byteLength - 1] << 24)
      ) >>> 0;
    }
    initialCap = (hint > 0 && hint <= safeHintCap)
      ? hint
      : Math.min(limit, Math.max(65_536, src.byteLength * 4));
  }

  let out = new Uint8Array(initialCap);
  let offset = 0;

  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  // Keep the inflater's queued output bounded even for highly compressible input.
  const writePromise = (async () => {
    for (let i = 0; i < src.byteLength; i += 16384) {
      await writer.write(src.subarray(i, i + 16384));
    }
    await writer.close();
  })();
  // Prevent unhandledRejection when corrupt/aborted input errors the readable side first
  writePromise.catch(() => {});

  const reader = ds.readable.getReader();
  const onAbort = signal
    ? () => {
        reader.cancel().catch(() => {});
        writer.abort().catch(() => {});
      }
    : null;
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) throw makeAbortError();
      const { value, done } = await reader.read();
      if (done) break;
      const nextEnd = offset + value.byteLength;
      if (nextEnd > limit) {
        throw makeSizeError(`Decompressed size exceeds limit (${limit} bytes)`);
      }
      if (nextEnd > out.byteLength) {
        let nextCap = out.byteLength || 65_536;
        while (nextCap < nextEnd) {
          nextCap = Math.min(limit, Math.max(nextEnd, nextCap * 2));
        }
        const grown = new Uint8Array(nextCap);
        grown.set(out.subarray(0, offset), 0);
        out = grown;
      }
      out.set(value, offset);
      offset = nextEnd;
    }
    await writePromise;
    if (signal?.aborted) throw makeAbortError();
  } catch (err) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    await writePromise.catch(() => {});
    if (signal?.aborted) throw makeAbortError();
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  if (expectedBytes !== null && offset !== expectedBytes) {
    throw makeSizeError(`Decompressed size mismatch: expected ${expectedBytes}, got ${offset}`);
  }
  return offset === out.byteLength ? out : out.slice(0, offset);
}

/**
 * Detect gzip magic (0x1f 0x8b) and decompress transparently if gzipped.
 */
export async function maybeGunzip(bytes, opts = undefined) {
  bytes = inputView(bytes);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return gunzipBytes(bytes, opts);
  }
  const { expectedBytes = null, maxBytes = DEFAULT_MAX_GUNZIP_BYTES } = opts ?? {};
  validateLimits(expectedBytes, maxBytes);
  if (expectedBytes !== null && bytes.byteLength !== expectedBytes) {
    throw makeSizeError(`Payload size mismatch: expected ${expectedBytes}, got ${bytes.byteLength}`);
  }
  if (bytes.byteLength > maxBytes) {
    throw makeSizeError(`Payload size exceeds limit (${maxBytes} bytes)`);
  }
  return bytes;
}

function validatePageCounts(ramSize, uniquePageCount, mappingCount) {
  if (!Number.isSafeInteger(ramSize) || ramSize <= 0 || ramSize > MAX_RAM_BYTES ||
      ramSize % SNAPSHOT_PAGE_SIZE !== 0) {
    throw new Error(`Invalid snapshot RAM size: ${ramSize}`);
  }
  const maxPages = ramSize / SNAPSHOT_PAGE_SIZE;
  if (uniquePageCount > maxPages || mappingCount > maxPages) {
    throw new Error('Snapshot page counts exceed RAM size');
  }
  return maxPages;
}

function validateHotAndCold(maxPages, uniquePageCount, mappingCount, getMapping, coldGroups) {
  const hotSet = new Uint8Array(maxPages);
  for (let i = 0; i < mappingCount; i++) {
    const [pageIdx, uniqueId] = getMapping(i);
    if (pageIdx >= maxPages || uniqueId >= uniquePageCount) {
      throw new Error(`Corrupt sparse page mapping at index ${i}: page=${pageIdx}, uniqueId=${uniqueId}`);
    }
    if (hotSet[pageIdx]) {
      throw new Error(`Duplicate sparse page mapping for page ${pageIdx}`);
    }
    hotSet[pageIdx] = 1;
  }
  if (coldGroups !== undefined) {
    if (!Array.isArray(coldGroups) || coldGroups.length === 0) {
      throw new Error('Paged snapshot requires non-empty coldGroups array');
    }
    const maxGroups = Math.ceil(maxPages / GROUP_PAGES);
    if (coldGroups.length > maxGroups) {
      throw new Error(`Too many coldGroups (${coldGroups.length} > ${maxGroups})`);
    }
    const seenGroups = new Set();
    for (const g of coldGroups) {
      if (!g || typeof g !== 'object') throw new Error('Invalid coldGroup entry');
      const { index, mask, hash } = g;
      if (!Number.isInteger(index) || index < 0 || (index + 1) * GROUP_PAGES > maxPages ||
          seenGroups.has(index) || !Number.isInteger(mask) || mask < 1 || mask > 0xffffffff ||
          typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new Error(`Invalid coldGroup entry at index ${index}`);
      }
      seenGroups.add(index);
      for (let bit = 0; bit < GROUP_PAGES; bit++) {
        if ((mask >>> bit) & 1) {
          const p = index * GROUP_PAGES + bit;
          if (hotSet[p]) {
            throw new Error(`Cold group ${index} overlaps hot snapshot page ${p}`);
          }
        }
      }
    }
  }
}

/**
 * Encode a TOSNAP binary snapshot (v1 full sparse, or v2 paged when header.coldGroups is present).
 * Using v2 for paged snapshots ensures older v1-only readers reject incomplete RAM loudly.
 */
export async function encodeSnapshot(header, uniquePagesBytes, mappingsUint32) {
  const uniquePageCount = uniquePagesBytes.byteLength / SNAPSHOT_PAGE_SIZE;
  if (!Number.isInteger(uniquePageCount)) {
    throw new Error('uniquePagesBytes length must be a multiple of 4096');
  }
  const mappingCount = mappingsUint32.length / 2;
  if (!Number.isInteger(mappingCount)) {
    throw new Error('mappingsUint32 length must be even');
  }

  const isPaged = header.coldGroups !== undefined;
  const formatVersion = isPaged ? SNAPSHOT_PAGED_VERSION : SNAPSHOT_VERSION;
  validateHotAndCold(
    validatePageCounts(header.ramSize, uniquePageCount, mappingCount),
    uniquePageCount,
    mappingCount,
    (i) => [mappingsUint32[i * 2], mappingsUint32[i * 2 + 1]],
    isPaged ? header.coldGroups : undefined,
  );

  const payloadSize = 8 + uniquePagesBytes.byteLength + mappingsUint32.byteLength;
  const payload = new Uint8Array(payloadSize);
  const pView = new DataView(payload.buffer);
  pView.setUint32(0, uniquePageCount, true);
  pView.setUint32(4, mappingCount, true);
  payload.set(uniquePagesBytes, 8);
  payload.set(
    new Uint8Array(mappingsUint32.buffer, mappingsUint32.byteOffset, mappingsUint32.byteLength),
    8 + uniquePagesBytes.byteLength,
  );

  const payloadSha256 = await sha256Hex(payload);
  const fullHeader = {
    ...header,
    formatVersion,
    pageSize: SNAPSHOT_PAGE_SIZE,
    uniquePageCount,
    sparsePageCount: mappingCount,
    payloadByteLength: payloadSize,
    payloadSha256,
  };
  const headerBytes = textEncoder.encode(JSON.stringify(fullHeader));
  if (headerBytes.byteLength > MAX_HEADER_BYTES) {
    throw makeSizeError('Snapshot header length exceeds limit');
  }

  const out = new Uint8Array(12 + headerBytes.byteLength + payloadSize);
  const oView = new DataView(out.buffer);
  oView.setUint32(0, SNAPSHOT_MAGIC, true);
  oView.setUint32(4, formatVersion, true);
  oView.setUint32(8, headerBytes.byteLength, true);
  out.set(headerBytes, 12);
  out.set(payload, 12 + headerBytes.byteLength);
  return { bytes: out, header: fullHeader };
}

/**
 * Parse, validate, and verify SHA-256 integrity of a TOSNAP v1 snapshot
 * (accepts either raw .tosnap or gzip-compressed .tosnap.gz Uint8Array).
 */
export async function parseSnapshot(inputBytes, { verifyHash = true } = {}) {
  const raw = await maybeGunzip(inputBytes);

  if (raw.byteLength < 20) {
    throw new Error(`Snapshot too small (${raw.byteLength} bytes)`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SNAPSHOT_MAGIC) {
    throw new Error(`Invalid snapshot magic: 0x${magic.toString(16)} (expected TOSN)`);
  }

  const version = view.getUint32(4, true);
  if (version !== SNAPSHOT_VERSION && version !== SNAPSHOT_PAGED_VERSION) {
    throw new Error(`Unsupported snapshot version ${version} (expected ${SNAPSHOT_VERSION} or ${SNAPSHOT_PAGED_VERSION})`);
  }

  const headerLen = view.getUint32(8, true);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 12 + headerLen + 8 > raw.byteLength) {
    throw new Error(`Corrupt snapshot header length: ${headerLen}`);
  }

  let header;
  try {
    header = JSON.parse(textDecoder.decode(raw.subarray(12, 12 + headerLen)));
  } catch (err) {
    throw new Error(`Corrupt snapshot JSON header: ${err.message}`);
  }

  if (header.formatVersion !== version) {
    throw new Error(`Header version mismatch: ${header.formatVersion} != ${version}`);
  }
  if (version === SNAPSHOT_VERSION && header.coldGroups !== undefined) {
    throw new Error('Snapshot v1 header cannot contain coldGroups (must be v2)');
  }
  if (version === SNAPSHOT_PAGED_VERSION && header.coldGroups === undefined) {
    throw new Error('Snapshot v2 header missing coldGroups');
  }
  if (header.pageSize !== SNAPSHOT_PAGE_SIZE) {
    throw new Error(`Unsupported page size: ${header.pageSize}`);
  }
  if (!header.cpu || !header.cpu.gpr || !header.cpu.segments) {
    throw new Error('Snapshot header missing required CPU state');
  }

  const payloadOffset = 12 + headerLen;
  const payload = raw.subarray(payloadOffset);
  if (header.payloadByteLength !== undefined && payload.byteLength !== header.payloadByteLength) {
    throw new Error(
      `Snapshot payload length mismatch: got ${payload.byteLength}, expected ${header.payloadByteLength}`,
    );
  }

  const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const uniquePageCount = pView.getUint32(0, true);
  const mappingCount = pView.getUint32(4, true);
  const maxPages = validatePageCounts(header.ramSize, uniquePageCount, mappingCount);
  if (verifyHash !== false) {
    if (!Object.hasOwn(header, 'payloadSha256') || typeof header.payloadSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(header.payloadSha256)) {
      throw new Error('Snapshot integrity check failed: missing or invalid payloadSha256');
    }
    const actualHash = await sha256Hex(payload);
    if (actualHash !== header.payloadSha256) {
      throw new Error(
        `Snapshot integrity check failed: expected ${header.payloadSha256}, got ${actualHash}`,
      );
    }
  }

  const expectedBytes = 8 + uniquePageCount * SNAPSHOT_PAGE_SIZE + mappingCount * 8;
  if (payload.byteLength !== expectedBytes) {
    throw new Error(
      `Snapshot payload structure mismatch: ${payload.byteLength} != ${expectedBytes}`,
    );
  }

  const uniqueDataOffset = 8;
  const mappingsOffset = uniqueDataOffset + uniquePageCount * SNAPSHOT_PAGE_SIZE;
  const parsedMView = new DataView(payload.buffer, payload.byteOffset + mappingsOffset, mappingCount * 8);
  validateHotAndCold(
    maxPages,
    uniquePageCount,
    mappingCount,
    (i) => [parsedMView.getUint32(i * 8, true), parsedMView.getUint32(i * 8 + 4, true)],
    version === SNAPSHOT_PAGED_VERSION ? header.coldGroups : undefined,
  );

  return {
    header,
    uniquePageCount,
    mappingCount,
    restoreRam(targetRam, { skipZeroFill = false } = {}) {
      if (targetRam.byteLength < header.ramSize) {
        throw new Error(`Target RAM buffer (${targetRam.byteLength}) smaller than snapshot (${header.ramSize})`);
      }
      if (!skipZeroFill) {
        targetRam.fill(0);
      }
      const mView = new DataView(payload.buffer, payload.byteOffset + mappingsOffset, mappingCount * 8);
      for (let i = 0; i < mappingCount; i++) {
        const pageIdx = mView.getUint32(i * 8, true);
        const uniqueId = mView.getUint32(i * 8 + 4, true);
        if (pageIdx >= maxPages || uniqueId >= uniquePageCount) {
          throw new Error(`Corrupt sparse page mapping at index ${i}: page=${pageIdx}, uniqueId=${uniqueId}`);
        }
        const srcOff = uniqueDataOffset + uniqueId * SNAPSHOT_PAGE_SIZE;
        targetRam.set(
          payload.subarray(srcOff, srcOff + SNAPSHOT_PAGE_SIZE),
          pageIdx * SNAPSHOT_PAGE_SIZE,
        );
      }
    },
  };
}
