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
export const SNAPSHOT_PAGE_SIZE = 4096;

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

/**
 * Decompress a gzip Uint8Array using native DecompressionStream('gzip').
 */
export async function gunzipBytes(gzBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(gzBytes).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Detect gzip magic (0x1f 0x8b) and decompress transparently if gzipped.
 */
export async function maybeGunzip(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return gunzipBytes(bytes);
  }
  return bytes;
}

/**
 * Encode a TOSNAP v1 binary snapshot (raw, uncompressed).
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
    formatVersion: SNAPSHOT_VERSION,
    pageSize: SNAPSHOT_PAGE_SIZE,
    uniquePageCount,
    sparsePageCount: mappingCount,
    payloadByteLength: payloadSize,
    payloadSha256,
  };
  const headerBytes = textEncoder.encode(JSON.stringify(fullHeader));

  const out = new Uint8Array(12 + headerBytes.byteLength + payloadSize);
  const oView = new DataView(out.buffer);
  oView.setUint32(0, SNAPSHOT_MAGIC, true);
  oView.setUint32(4, SNAPSHOT_VERSION, true);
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
  const raw = await maybeGunzip(
    inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes),
  );

  if (raw.byteLength < 20) {
    throw new Error(`Snapshot too small (${raw.byteLength} bytes)`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SNAPSHOT_MAGIC) {
    throw new Error(`Invalid snapshot magic: 0x${magic.toString(16)} (expected TOSN)`);
  }

  const version = view.getUint32(4, true);
  if (version !== SNAPSHOT_VERSION) {
    throw new Error(`Unsupported snapshot version ${version} (expected ${SNAPSHOT_VERSION})`);
  }

  const headerLen = view.getUint32(8, true);
  if (headerLen === 0 || 12 + headerLen + 8 > raw.byteLength) {
    throw new Error(`Corrupt snapshot header length: ${headerLen}`);
  }

  let header;
  try {
    header = JSON.parse(textDecoder.decode(raw.subarray(12, 12 + headerLen)));
  } catch (err) {
    throw new Error(`Corrupt snapshot JSON header: ${err.message}`);
  }

  if (header.formatVersion !== SNAPSHOT_VERSION) {
    throw new Error(`Header version mismatch: ${header.formatVersion}`);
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

  if (verifyHash && header.payloadSha256) {
    const actualHash = await sha256Hex(payload);
    if (actualHash !== header.payloadSha256) {
      throw new Error(
        `Snapshot integrity check failed: expected ${header.payloadSha256}, got ${actualHash}`,
      );
    }
  }

  const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const uniquePageCount = pView.getUint32(0, true);
  const mappingCount = pView.getUint32(4, true);
  const expectedBytes = 8 + uniquePageCount * SNAPSHOT_PAGE_SIZE + mappingCount * 8;
  if (payload.byteLength !== expectedBytes) {
    throw new Error(
      `Snapshot payload structure mismatch: ${payload.byteLength} != ${expectedBytes}`,
    );
  }

  const uniqueDataOffset = 8;
  const mappingsOffset = uniqueDataOffset + uniquePageCount * SNAPSHOT_PAGE_SIZE;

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
      const maxPages = header.ramSize / SNAPSHOT_PAGE_SIZE;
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
