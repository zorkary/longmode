import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sha256HexSync } from '../src/core/sha256.js';
import { GROUP_BYTES, createPageReader, syncHttpPageReader } from '../src/core/snapshot-pages.js';

function nodeSha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

test('pure-JS sha256HexSync matches node:crypto across edge lengths and 128 KiB blocks', () => {
  const cases = [
    new Uint8Array(0),
    new TextEncoder().encode('abc'),
    new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    new Uint8Array(55).fill(0x61),
    new Uint8Array(56).fill(0x62),
    new Uint8Array(63).fill(0x63),
    new Uint8Array(64).fill(0x64),
    new Uint8Array(65).fill(0x65),
    new Uint8Array(127).fill(0x66),
    new Uint8Array(128).fill(0x67),
    crypto.randomBytes(GROUP_BYTES),
  ];
  for (const buf of cases) {
    assert.equal(sha256HexSync(buf), nodeSha256(buf), `SHA-256 mismatch for len=${buf.byteLength}`);
  }
});

test('syncHttpPageReader validates baseUrl, verifies SHA-256, and fails closed on HTTP/size/hash errors', () => {
  assert.throws(() => syncHttpPageReader('https://evil.example/pages'), /Unsafe/);
  assert.throws(() => syncHttpPageReader('/pages/../secret'), /Unsafe/);
  assert.throws(() => syncHttpPageReader('relative/path'), /Unsafe/);

  const goodBytes = new Uint8Array(GROUP_BYTES);
  for (let i = 0; i < goodBytes.length; i++) goodBytes[i] = (i * 31 + 7) & 0xff;
  const goodHash = nodeSha256(goodBytes);

  const requestedUrls = [];
  let fetched = 0;
  const reader = syncHttpPageReader('/snapshots/ram-pages', {
    onFetch: () => { fetched++; },
    createXhr: () => ({
      status: 0,
      response: null,
      responseType: '',
      withCredentials: true,
      open(method, url, asyncFlag) {
        assert.equal(method, 'GET');
        assert.equal(asyncFlag, false);
        requestedUrls.push(url);
      },
      send() {
        assert.equal(this.responseType, 'arraybuffer');
        assert.equal(this.withCredentials, false);
        this.status = 200;
        this.response = goodBytes.slice().buffer;
      },
    }),
  });

  const ram = new Uint8Array(GROUP_BYTES * 2);
  const ensure = createPageReader([{ index: 1, mask: 0b101, hash: goodHash }], ram, reader);
  // Page in group 0 is untouched
  ensure(0);
  assert.equal(fetched, 0);
  // Touch page 32 (group 1, bit 0) -> triggers single verified sync XHR fetch
  ensure(32);
  assert.equal(fetched, 1);
  assert.deepEqual(requestedUrls, ['/snapshots/ram-pages/g0001.bin']);
  assert.deepEqual(ram.subarray(32 * 4096, 33 * 4096), goodBytes.subarray(0, 4096));
  // Bit 1 was masked out -> remains zero
  assert.equal(ram[33 * 4096], 0);
  // Bit 2 was in mask -> loaded!
  assert.deepEqual(ram.subarray(34 * 4096, 35 * 4096), goodBytes.subarray(2 * 4096, 3 * 4096));
  // Second access to group 1 is already resident -> no re-fetch
  ensure(34);
  assert.equal(fetched, 1);

  // Corrupt payload must fail closed and latch reader closed
  const badReader = syncHttpPageReader('/snapshots/ram-pages', {
    createXhr: () => ({
      status: 200,
      responseType: '',
      withCredentials: true,
      response: null,
      open() {},
      send() {
        const corrupted = goodBytes.slice();
        corrupted[123] ^= 1;
        this.response = corrupted.buffer;
      },
    }),
  });
  assert.throws(() => badReader(1, goodHash), /integrity mismatch/i);
  assert.throws(() => badReader(1, goodHash), /closed after prior error/i);

  // Non-200 HTTP must fail closed
  const err404Reader = syncHttpPageReader('/snapshots/ram-pages', {
    createXhr: () => ({ status: 404, response: null, open() {}, send() {} }),
  });
  assert.throws(() => err404Reader(1, goodHash), /HTTP 404/);

  // Truncated response must fail closed
  const shortReader = syncHttpPageReader('/snapshots/ram-pages', {
    createXhr: () => ({ status: 200, response: new ArrayBuffer(1024), open() {}, send() {} }),
  });
  assert.throws(() => shortReader(1, goodHash), /length mismatch/i);
});
