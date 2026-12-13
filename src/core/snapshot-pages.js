// Optional cold pages for an authenticated sparse snapshot. The container (including
// the index) must be pinned by its host. Never mark a TLB entry valid before load.
import { sha256HexSync } from './sha256.js';

export const GROUP_BYTES = 32 * 4096;

export function createPageReader(groups, ram, readVerified) {
  if (!Array.isArray(groups) || groups.length > Math.ceil(ram.length / GROUP_BYTES) ||
      typeof readVerified !== 'function') throw Error('Missing snapshot page reader');
  const remaining = new Map();
  for (const { index, mask, hash } of groups) {
    if (!Number.isInteger(index) || index < 0 || (index + 1) * GROUP_BYTES > ram.length ||
        remaining.has(index) || !Number.isInteger(mask) || mask < 1 || mask > 0xffffffff ||
        typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw Error('Invalid snapshot page group');
    remaining.set(index, { mask, hash });
  }
  return page => {
    const index = page >>> 5;
    const group = remaining.get(index);
    if (!group || !((group.mask >>> (page & 31)) & 1)) return;
    const bytes = readVerified(index, group.hash);
    if (!(bytes instanceof Uint8Array) || bytes.length !== GROUP_BYTES) throw Error('Incomplete page group');
    // A group can include hot pages or newly written zero pages. Do not replace them.
    for (let i = 0; i < 32; i++) {
      if ((group.mask >>> i) & 1) {
        ram.set(bytes.subarray(i * 4096, (i + 1) * 4096), index * GROUP_BYTES + i * 4096);
      }
    }
    remaining.delete(index);
  };
}

// Called on a dedicated worker only when the host provides COOP/COEP SharedArrayBuffer.
// Waiting here preserves the exact in-flight instruction, including earlier stores,
// interrupt frames, device reads and REP progress.
export function sharedPageReader(buffer, request, timeoutMs = 12000) {
  if (typeof SharedArrayBuffer === 'undefined' || !(buffer instanceof SharedArrayBuffer) ||
      buffer.byteLength !== GROUP_BYTES + 4) throw Error('Page channel unavailable');
  const state = new Int32Array(buffer, 0, 1);
  const bytes = new Uint8Array(buffer, 4);
  let failed = false;
  return (index, hash) => {
    if (failed) throw Error('Page channel closed');
    Atomics.store(state, 0, 0);
    request({ type: 'page', index, hash });
    const status = Atomics.wait(state, 0, 0, timeoutMs);
    if (status === 'timed-out' || Atomics.load(state, 0) !== 1) {
      failed = true;
      throw Error('Snapshot page unavailable or corrupt');
    }
    return bytes;
  };
}

function normalizeSafeBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0 || baseUrl.length > 256) {
    throw Error('Invalid snapshot page baseUrl');
  }
  if (!baseUrl.startsWith('/') || baseUrl.startsWith('//') ||
      baseUrl.includes('..') || baseUrl.includes('?') || baseUrl.includes('#') ||
      /[\s\\:]/.test(baseUrl)) {
    throw Error(`Unsafe snapshot page baseUrl: ${baseUrl}`);
  }
  return baseUrl.replace(/\/+$/, '');
}

/**
 * Non-isolated synchronous cold-page reader for Dedicated Web Workers.
 *
 * Works without SharedArrayBuffer, COOP, or COEP headers by fetching pinned
 * same-origin 128 KiB page groups via synchronous XMLHttpRequest inside the
 * Worker (browser transparently handles HTTP Content-Encoding: gzip/br) and
 * verifying each group's exact SHA-256 digest synchronously in pure JS.
 */
export function syncHttpPageReader(
  baseUrl,
  { createXhr = null, onFetch = null, timeoutMs = 12000 } = {},
) {
  const safeBase = normalizeSafeBaseUrl(baseUrl);
  const makeXhr = createXhr || (() => {
    if (typeof XMLHttpRequest === 'undefined') {
      throw Error('Synchronous XMLHttpRequest is unavailable in this runtime');
    }
    return new XMLHttpRequest();
  });
  let failed = false;

  return (index, hash) => {
    if (failed) throw Error('Snapshot page reader closed after prior error');
    if (!Number.isInteger(index) || index < 0 || index > 9999) {
      failed = true;
      throw Error(`Invalid snapshot page group index: ${index}`);
    }
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      failed = true;
      throw Error(`Invalid snapshot page group hash for index ${index}`);
    }

    const file = `g${String(index).padStart(4, '0')}.bin`;
    const url = `${safeBase}/${file}`;
    const xhr = makeXhr();
    try {
      xhr.open('GET', url, false);
      xhr.responseType = 'arraybuffer';
      xhr.withCredentials = false;
      try { xhr.timeout = timeoutMs; } catch {}
      xhr.send(null);
    } catch (err) {
      failed = true;
      throw Error(`Snapshot page fetch failed (${file}): ${err?.message || String(err)}`);
    }

    if (xhr.status !== 200) {
      failed = true;
      throw Error(`Snapshot page unavailable (${file}): HTTP ${xhr.status}`);
    }

    const resp = xhr.response;
    if (!(resp instanceof ArrayBuffer) || resp.byteLength !== GROUP_BYTES) {
      failed = true;
      throw Error(
        `Snapshot page length mismatch (${file}): got ${resp instanceof ArrayBuffer ? resp.byteLength : 'non-ArrayBuffer'}, expected ${GROUP_BYTES}`,
      );
    }

    const bytes = new Uint8Array(resp);
    const actualHash = sha256HexSync(bytes);
    if (actualHash !== hash) {
      failed = true;
      throw Error(`Snapshot page integrity mismatch (${file}): expected ${hash}, got ${actualHash}`);
    }

    if (onFetch) onFetch(index, GROUP_BYTES);
    return bytes;
  };
}
