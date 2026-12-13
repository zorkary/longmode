/**
 * Partition a user-built TOSNAP v1 snapshot (e.g. snapshots/templeos-v503-256m.tosnap.gz)
 * into a TOSNAP v2 demand-paged hot snapshot plus SHA-256-verified 128 KiB cold RAM
 * page groups under snapshots/ram-pages/.
 *
 * Enables ~88% smaller cold transfer and much lower initial RAM RSS on non-isolated
 * origins (NO COOP/COEP headers required) via Worker synchronous XHR + pure-JS SHA-256,
 * while preserving 100% of guest RAM bit-for-bit.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createPackDirectory, requireUnused, writePackFile } from './pack-output.mjs';
import { TempleMachine } from '../src/core/machine.js';
import { parseSnapshot, encodeSnapshot, SNAPSHOT_PAGE_SIZE } from '../src/core/snapshot.js';
import { GROUP_BYTES, createPageReader } from '../src/core/snapshot-pages.js';
import { ChunkedCowDisk } from '../src/core/devices/chunked-disk.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const ramArgIdx = process.argv.indexOf('--ram-mb');
const ramMb = ramArgIdx >= 0 ? Number(process.argv[ramArgIdx + 1]) : 256;
const suffix = ramMb === 512 ? '' : `-${ramMb}m`;

const inSnapPath = path.join(rootDir, 'snapshots', `templeos-v503${suffix}.tosnap.gz`);
const outSnapPath = path.join(rootDir, 'snapshots', `templeos-v503${suffix}-paged.tosnap.gz`);
const outPagesDir = path.join(rootDir, 'snapshots', 'ram-pages');
const chunkDir = path.join(rootDir, 'snapshots', 'disk-chunks');
const chunkManPath = path.join(chunkDir, 'manifest.json');
const rawDiskPath = path.join(rootDir, 'disks', 'templeos-base.raw');

if (!fs.existsSync(inSnapPath)) {
  throw new Error(`Missing source snapshot: ${inSnapPath} (run pack:snapshot:256m first)`);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeDisk() {
  if (fs.existsSync(chunkManPath)) {
    const manifest = JSON.parse(fs.readFileSync(chunkManPath, 'utf8'));
    return new ChunkedCowDisk({
      manifest,
      maxCacheBytes: 8 * 1024 * 1024,
      readAhead: 1,
      fetchChunk: async (m) => new Uint8Array(fs.readFileSync(path.join(chunkDir, m.file))),
    });
  }
  if (fs.existsSync(rawDiskPath)) {
    return new Uint8Array(fs.readFileSync(rawDiskPath));
  }
  return null;
}

async function runChunked(vm, maxInstr, maxVirtNs) {
  const i0 = vm.cpu.instructionsExecuted;
  const v0 = vm.virtualTimeNs;
  while ((vm.cpu.instructionsExecuted - i0) < maxInstr && (vm.virtualTimeNs - v0) < maxVirtNs) {
    const r = vm.run({
      maxInstructions: Math.min(maxInstr - (vm.cpu.instructionsExecuted - i0), 1_000_000),
      maxVirtualNs: maxVirtNs - (vm.virtualTimeNs - v0),
    });
    if (r.pendingDiskChunk >= 0) {
      await vm.fulfillPendingDiskRead();
      continue;
    }
    if (r.executed === 0 && (vm.virtualTimeNs - v0) >= maxVirtNs) break;
  }
}

requireUnused(outPagesDir);
requireUnused(outSnapPath);
console.log(`Loading source snapshot ${inSnapPath}...`);
const srcGz = fs.readFileSync(inSnapPath);
const parsed = await parseSnapshot(srcGz, { verifyHash: true });
const fullRam = new Uint8Array(parsed.header.ramSize);
parsed.restoreRam(fullRam, { skipZeroFill: true });

// Identify the hot 4 KiB working set touched during idle prompt, typing, and Dir;
// Writes made during this training run are discarded; only the original snapshot RAM is partitioned.
console.log('Tracing interactive shell working set (idle + typing + Dir;)...');
const vm = new TempleMachine({ deterministic: true });
await vm.init(srcGz, makeDisk(), { verifyHash: false });
const hotPagesSet = new Set();
vm.mem.ensurePage = (p) => hotPagesSet.add(p);
vm.mem.flushTlb();

await runChunked(vm, 40_000_000, 1_000e6);
vm.typeStringDeterministic('Dir;\n', { keyVirtualMs: 12, maxInstrPerKey: 300_000 });
await runChunked(vm, 60_000_000, 1_500e6);
vm.dispose();

createPackDirectory(outPagesDir);

const zeros = Buffer.alloc(SNAPSHOT_PAGE_SIZE);
const uniqueHotMap = new Map();
const hotChunks = [];
const hotMappings = [];
const coldGroups = [];
const manifestGroups = [];
let totalColdGzBytes = 0;

for (let base = 0; base < fullRam.byteLength; base += GROUP_BYTES) {
  const groupBuf = Buffer.alloc(GROUP_BYTES);
  let mask = 0;
  for (let bit = 0; bit < 32; bit++) {
    const off = base + bit * SNAPSHOT_PAGE_SIZE;
    const p = off / SNAPSHOT_PAGE_SIZE;
    const slice = Buffer.from(fullRam.buffer, off, SNAPSHOT_PAGE_SIZE);
    if (slice.equals(zeros)) continue;
    if (hotPagesSet.has(p)) {
      const h = sha256Hex(slice);
      let uid = uniqueHotMap.get(h);
      if (uid === undefined) {
        uid = hotChunks.length;
        uniqueHotMap.set(h, uid);
        hotChunks.push(slice);
      }
      hotMappings.push(p, uid);
    } else {
      mask |= (1 << bit);
      slice.copy(groupBuf, bit * SNAPSHOT_PAGE_SIZE);
    }
  }
  if (mask !== 0) {
    const index = base / GROUP_BYTES;
    const hash = sha256Hex(groupBuf);
    const file = `g${String(index).padStart(4, '0')}.bin.gz`;
    const gz = zlib.gzipSync(groupBuf, { level: 9 });
    writePackFile(path.join(outPagesDir, file), gz);
    totalColdGzBytes += gz.byteLength;
    coldGroups.push({ index, mask: mask >>> 0, hash });
    manifestGroups.push({ index, file, gzipBytes: gz.byteLength, sha256: hash });
  }
}

const { bytes: v2Raw, header: v2Header } = await encodeSnapshot(
  { ...parsed.header, coldGroups },
  Buffer.concat(hotChunks),
  new Uint32Array(hotMappings),
);
const v2Gz = zlib.gzipSync(v2Raw, { level: 9 });

const manifest = {
  formatVersion: 1,
  createdAt: new Date().toISOString(),
  ramSize: parsed.header.ramSize,
  groupBytes: GROUP_BYTES,
  hotUniquePages: hotChunks.length,
  hotMappings: hotMappings.length / 2,
  hotSnapshotGzipBytes: v2Gz.byteLength,
  coldGroupCount: manifestGroups.length,
  totalColdGzipBytes: totalColdGzBytes,
  groups: manifestGroups,
};

// Bit-for-bit lossless round-trip verification against original full 256 MiB RAM!
const verifyParsed = await parseSnapshot(v2Gz, { verifyHash: true });
const rebuilt = new Uint8Array(verifyParsed.header.ramSize);
verifyParsed.restoreRam(rebuilt, { skipZeroFill: true });
const ensure = createPageReader(verifyParsed.header.coldGroups, rebuilt, (index, expectedHash) => {
  const file = `g${String(index).padStart(4, '0')}.bin.gz`;
  const raw = new Uint8Array(zlib.gunzipSync(fs.readFileSync(path.join(outPagesDir, file))));
  if (sha256Hex(raw) !== expectedHash) {
    throw new Error(`Round-trip cold group ${index} SHA-256 mismatch`);
  }
  return raw;
});
for (let p = 0; p < rebuilt.byteLength / SNAPSHOT_PAGE_SIZE; p++) ensure(p);
if (Buffer.compare(Buffer.from(fullRam), Buffer.from(rebuilt)) !== 0) {
  throw new Error('Lossy paged snapshot: rebuilt RAM does not match source RAM bit-for-bit');
}

// Leave the browser on v1 until both the pages and their manifest are verified.
writePackFile(path.join(outPagesDir, 'manifest.json'), JSON.stringify(manifest) + '\n');
writePackFile(outSnapPath, v2Gz);

console.log(
  `Packed TOSNAP v2 non-isolated paged snapshot (${ramMb} MiB):\n` +
  `  Source v1 gzip:  ${srcGz.byteLength} B (${(srcGz.byteLength / 1048576).toFixed(2)} MiB)\n` +
  `  Hot v2 gzip:     ${v2Gz.byteLength} B (${(v2Gz.byteLength / 1048576).toFixed(2)} MiB, -${((1 - v2Gz.byteLength / srcGz.byteLength) * 100).toFixed(1)}%)\n` +
  `  Hot pages:       ${hotMappings.length / 2} (${hotChunks.length} unique, ${((hotMappings.length / 2) * 4 / 1024).toFixed(2)} MiB)\n` +
  `  Cold groups:     ${manifestGroups.length} (${(totalColdGzBytes / 1048576).toFixed(2)} MiB gzip on disk)\n` +
  `  Header v${v2Header.formatVersion} bit-for-bit lossless round-trip verified!`,
);
