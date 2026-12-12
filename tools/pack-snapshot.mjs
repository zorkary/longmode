import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { encodeSnapshot, parseSnapshot, SNAPSHOT_PAGE_SIZE } from '../src/core/snapshot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const ramArgIdx = process.argv.indexOf('--ram-mb');
const ramMb = ramArgIdx >= 0 ? Number(process.argv[ramArgIdx + 1]) : 512;
const suffix = ramMb === 512 ? '' : `-${ramMb}m`;
const rawDir = path.join(rootDir, 'tmp', `raw-snapshot${suffix}`);
const snapDir = path.join(rootDir, 'snapshots');
const baseDiskPath = path.join(rootDir, 'disks', 'templeos-base.raw');
const isoPath = path.join(rootDir, 'images', 'TempleOS.ISO');
fs.mkdirSync(snapDir, { recursive: true });

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function parseRegistersTxt(text) {
  const hexField = (name) => {
    const m = text.match(new RegExp(`\\b${name}\\s*=([0-9a-fA-F]+)`));
    if (!m) throw new Error(`Missing register ${name} in registers.txt`);
    return m[1].toLowerCase().padStart(16, '0');
  };

  const gprNames = ['RAX', 'RBX', 'RCX', 'RDX', 'RSI', 'RDI', 'RBP', 'RSP', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15'];
  const gpr = {};
  for (const name of gprNames) {
    gpr[name.toLowerCase()] = hexField(name);
  }

  const rip = hexField('RIP');
  const rflMatch = text.match(/\bRFL=([0-9a-fA-F]+)/);
  if (!rflMatch) throw new Error('Missing RFL');
  const rflags = parseInt(rflMatch[1], 16);

  const cpl = parseInt(text.match(/\bCPL=(\d+)/)?.[1] ?? '0', 10);
  const a20 = parseInt(text.match(/\bA20=(\d+)/)?.[1] ?? '1', 10);
  const halted = parseInt(text.match(/\bHLT=(\d+)/)?.[1] ?? '0', 10) !== 0;

  const parseSeg = (name) => {
    const m = text.match(new RegExp(`^${name}\\s*=([0-9a-fA-F]+)\\s+([0-9a-fA-F]+)\\s+([0-9a-fA-F]+)\\s+([0-9a-fA-F]+)`, 'm'));
    if (!m) throw new Error(`Missing segment ${name}`);
    return {
      sel: parseInt(m[1], 16),
      base: m[2].toLowerCase().padStart(16, '0'),
      limit: parseInt(m[3], 16),
      flags: parseInt(m[4], 16),
    };
  };

  const segments = {
    es: parseSeg('ES'),
    cs: parseSeg('CS'),
    ss: parseSeg('SS'),
    ds: parseSeg('DS'),
    fs: parseSeg('FS'),
    gs: parseSeg('GS'),
    ldt: parseSeg('LDT'),
    tr: parseSeg('TR'),
  };

  const parseTable = (name) => {
    const m = text.match(new RegExp(`^${name}=\\s+([0-9a-fA-F]+)\\s+([0-9a-fA-F]+)`, 'm'));
    if (!m) throw new Error(`Missing table ${name}`);
    return {
      base: m[1].toLowerCase().padStart(16, '0'),
      limit: parseInt(m[2], 16),
    };
  };

  const gdt = parseTable('GDT');
  const idt = parseTable('IDT');

  const cr0 = parseInt(text.match(/\bCR0=([0-9a-fA-F]+)/)[1], 16);
  const cr2 = hexField('CR2');
  const cr3 = hexField('CR3');
  const cr4 = parseInt(text.match(/\bCR4=([0-9a-fA-F]+)/)[1], 16);
  const efer = parseInt(text.match(/\bEFER=([0-9a-fA-F]+)/)[1], 16);

  const fcw = parseInt(text.match(/\bFCW=([0-9a-fA-F]+)/)[1], 16);
  const fsw = parseInt(text.match(/\bFSW=([0-9a-fA-F]+)/)[1], 16);
  const ftw = parseInt(text.match(/\bFTW=([0-9a-fA-F]+)/)[1], 16);
  const mxcsr = parseInt(text.match(/\bMXCSR=([0-9a-fA-F]+)/)[1], 16);

  const st = [];
  for (let i = 0; i < 8; i++) {
    const m = text.match(new RegExp(`FPR${i}=([0-9a-fA-F]+)\\s+([0-9a-fA-F]+)`));
    if (!m) throw new Error(`Missing FPR${i}`);
    st.push({
      mantissaHex: m[1].toLowerCase().padStart(16, '0'),
      exp: parseInt(m[2], 16),
    });
  }

  return {
    gpr,
    rip,
    rflags,
    cpl,
    a20,
    halted,
    segments,
    gdt,
    idt,
    cr0,
    cr2,
    cr3,
    cr4,
    efer,
    msrs: {
      fsBase: segments.fs.base,
      gsBase: segments.gs.base,
      kernelGsBase: '0000000000000000',
      efer: efer.toString(16).padStart(16, '0'),
      apicBase: '00000000fee00900',
    },
    x87: {
      fcw,
      fsw,
      ftw,
      ftwIsAbridged: true,
      mxcsr,
      st,
    },
  };
}

function parsePicTxt(text) {
  const parseOne = (name) => {
    const m = text.match(
      new RegExp(`${name}:\\s*irr=([0-9a-f]+)\\s+imr=([0-9a-f]+)\\s+isr=([0-9a-f]+)\\s+hprio=(\\d+)\\s+irq_base=([0-9a-f]+)\\s+rr_sel=(\\d+)\\s+elcr=([0-9a-f]+)`),
    );
    if (!m) throw new Error(`Missing ${name} line in pic.txt`);
    return {
      irr: parseInt(m[1], 16),
      imr: parseInt(m[2], 16),
      isr: parseInt(m[3], 16),
      priorityBase: parseInt(m[4], 10),
      irqBase: parseInt(m[5], 16),
      elcr: parseInt(m[7], 16),
    };
  };
  return {
    master: parseOne('pic0'),
    slave: parseOne('pic1'),
  };
}

function parseLapicTxt(text) {
  const hex = (re, def) => {
    const m = text.match(re);
    return m ? parseInt(m[1], 16) : def;
  };
  return {
    apicBaseMsr: 'fee00900',
    spiv: hex(/SPIV\s+0x([0-9a-fA-F]+)/, 0x1ff),
    tpr: hex(/TPR\s+0x([0-9a-fA-F]+)/, 0),
    lvt0: hex(/LVT0\s+0x([0-9a-fA-F]+)/, 0x8700),
    lvt1: hex(/LVT1\s+0x([0-9a-fA-F]+)/, 0x8400),
    lvtErr: hex(/LVTERR\s+0x([0-9a-fA-F]+)/, 0x10097),
    lvtTimer: hex(/LVTT\s+0x([0-9a-fA-F]+)/, 0x10000),
  };
}

console.log('Parsing captured QEMU state...');
const cpu = parseRegistersTxt(fs.readFileSync(path.join(rawDir, 'registers.txt'), 'utf8'));
const pic = parsePicTxt(fs.readFileSync(path.join(rawDir, 'pic.txt'), 'utf8'));
const lapic = parseLapicTxt(fs.readFileSync(path.join(rawDir, 'lapic.txt'), 'utf8'));

// Clear any stale masked IRQ14 IRR bit on slave so restored state starts clean
pic.slave.irr = 0;

console.log(`Scanning ${ramMb} MiB physical RAM for sparse nonzero & deduplicated 4 KiB pages...`);
const ramBuf = fs.readFileSync(path.join(rawDir, 'ram.bin'));
const ramSize = ramBuf.byteLength;
const totalPages = ramSize / SNAPSHOT_PAGE_SIZE;

const uniqueMap = new Map(); // sha256 -> uniqueId
const uniqueChunks = [];
const mappingList = [];
let nonzeroPages = 0;

for (let p = 0; p < totalPages; p++) {
  const off = p * SNAPSHOT_PAGE_SIZE;
  let anyNonZero = false;
  for (let i = off; i < off + SNAPSHOT_PAGE_SIZE; i++) {
    if (ramBuf[i] !== 0) {
      anyNonZero = true;
      break;
    }
  }
  if (!anyNonZero) continue;
  nonzeroPages++;

  const slice = ramBuf.subarray(off, off + SNAPSHOT_PAGE_SIZE);
  const hash = crypto.createHash('sha256').update(slice).digest('hex');
  let uid = uniqueMap.get(hash);
  if (uid === undefined) {
    uid = uniqueChunks.length;
    uniqueMap.set(hash, uid);
    uniqueChunks.push(slice);
  }
  mappingList.push(p, uid);
}

const uniquePagesBytes = Buffer.concat(uniqueChunks);
const mappingsUint32 = new Uint32Array(mappingList);

console.log(
  `RAM: ${ramSize} B total, ${nonzeroPages} nonzero pages (${(nonzeroPages * 4 / 1024).toFixed(2)} MiB), ` +
  `${uniqueChunks.length} unique pages (${(uniqueChunks.length * 4 / 1024).toFixed(2)} MiB)`,
);

function extractVgaPlanesFromPng(pngPath) {
  const data = fs.readFileSync(pngPath);
  let pos = 8;
  const idatChunks = [];
  let width = 0;
  let height = 0;
  while (pos < data.length) {
    const len = data.readUInt32BE(pos);
    const type = data.subarray(pos + 4, pos + 8).toString('ascii');
    const chunk = data.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    }
  }
  if (width !== 640 || height !== 480) {
    throw new Error(`Expected 640x480 VGA snapshot PNG, got ${width}x${height}`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));

  // Standard 16-color VGA palette (match closest exact color from QEMU screendump)
  const PALETTE_16 = [
    [0x00, 0x00, 0x00], // 0 Black
    [0x00, 0x00, 0xaa], // 1 Blue
    [0x00, 0xaa, 0x00], // 2 Green
    [0x00, 0xaa, 0xaa], // 3 Cyan
    [0xaa, 0x00, 0x00], // 4 Red
    [0xaa, 0x00, 0xaa], // 5 Magenta
    [0xaa, 0x55, 0x00], // 6 Brown
    [0xaa, 0xaa, 0xaa], // 7 Light Gray
    [0x55, 0x55, 0x55], // 8 Dark Gray
    [0x55, 0x55, 0xff], // 9 Light Blue
    [0x55, 0xff, 0x55], // 10 Light Green
    [0x55, 0xff, 0xff], // 11 Light Cyan
    [0xff, 0x55, 0x55], // 12 Light Red
    [0xff, 0x55, 0xff], // 13 Light Magenta
    [0xff, 0xff, 0x55], // 14 Yellow
    [0xff, 0xff, 0xff], // 15 White
  ];

  function nearestColorIndex(r, g, b) {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < 16; i++) {
      const dr = r - PALETTE_16[i][0];
      const dg = g - PALETTE_16[i][1];
      const db = b - PALETTE_16[i][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    if (bestDist > 200) {
      throw new Error(`Unexpected non-VGA RGB pixel (${r},${g},${b}) dist=${bestDist}`);
    }
    return best;
  }

  const planeBytes = 38400; // 80 bytes/row * 480 rows
  const planes = new Uint8Array(planeBytes * 4);
  const stride = width * 4 + 1;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride + 1;
    for (let col = 0; col < 80; col++) {
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = col * 8 + bit;
        const p = rowStart + x * 4;
        const idx = nearestColorIndex(raw[p], raw[p + 1], raw[p + 2]);
        const shift = 7 - bit;
        if (idx & 1) b0 |= (1 << shift);
        if (idx & 2) b1 |= (1 << shift);
        if (idx & 4) b2 |= (1 << shift);
        if (idx & 8) b3 |= (1 << shift);
      }
      const off = y * 80 + col;
      planes[off] = b0;
      planes[planeBytes + off] = b1;
      planes[planeBytes * 2 + off] = b2;
      planes[planeBytes * 3 + off] = b3;
    }
  }
  return planes;
}

const vgaPlanes = extractVgaPlanesFromPng(path.join(rootDir, 'captures', `qemu-snapshot${suffix}.png`));

// Read TempleOS's last calibrated HPET and TSC counters from captured RAM
// (TimeCal statics at 0x1689e [HPET 100 MHz] and 0x1688e [TSC 1 GHz]),
// advancing by ~3.5 ms so restored virtual time stays monotonic after pause.
const ramDv = new DataView(ramBuf.buffer, ramBuf.byteOffset, ramBuf.byteLength);
const lastCalHpet = ramDv.getBigUint64(0x1689e, true);
const lastCalTsc = ramDv.getBigUint64(0x1688e, true);
const hpetStart = lastCalHpet + 350_000n; // +3.5 ms at 100 MHz
const tscStart = lastCalTsc + 3_500_000n; // +3.5 ms at 1 GHz
cpu.tsc = tscStart.toString(10);

const header = {
  createdAt: new Date().toISOString(),
  guest: {
    os: 'TempleOS',
    version: 'V5.03 (2017-12-15)',
    isoSha256: sha256File(isoPath),
  },
  disk: {
    file: 'disks/templeos-base.raw',
    size: fs.statSync(baseDiskPath).size,
    sha256: sha256File(baseDiskPath),
  },
  ramSize,
  cpu,
  devices: {
    pic,
    lapic,
    hpet: {
      baseCounter: hpetStart.toString(10),
      config: '1',
    },
    pit: {
      ch0Reload: 1193, // Verified ~1000.15 Hz (2005 IRQ0 ticks in 2.00s)
      ch0Mode: 2,
      ch2Reload: 0,
      ch2Mode: 3,
      port61: 0,
    },
    rtc: {
      baseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 12),
    },
    ps2: {
      configByte: 0x47,
      mouseId: 0x03, // TempleOS V5.03 negotiates 4-byte IntelliMouse wheel protocol at boot
      mouseEnabled: true,
    },
    vga: {
      mode: '12h-640x480x16',
      planesCaptured: true,
      planesBase64: Buffer.from(vgaPlanes).toString('base64'),
    },
  },
};

const { bytes: snapRaw, header: finalHeader } = await encodeSnapshot(
  header,
  uniquePagesBytes,
  mappingsUint32,
);

const rawSnapPath = path.join(snapDir, `templeos-v503${suffix}.tosnap`);
const gzSnapPath = path.join(snapDir, `templeos-v503${suffix}.tosnap.gz`);
const brSnapPath = path.join(snapDir, `templeos-v503${suffix}.tosnap.br`);

fs.writeFileSync(rawSnapPath, snapRaw);
const snapGz = zlib.gzipSync(snapRaw, { level: 9 });
fs.writeFileSync(gzSnapPath, snapGz);
const snapBr = zlib.brotliCompressSync(snapRaw, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
});
fs.writeFileSync(brSnapPath, snapBr);

// Also compress base disk (raw gzip + Brotli) for transfer size measurements & browser serving
const diskBuf = fs.readFileSync(baseDiskPath);
let diskNonzeroSectors = 0;
for (let s = 0; s < diskBuf.byteLength; s += 512) {
  for (let i = s; i < s + 512; i++) {
    if (diskBuf[i] !== 0) {
      diskNonzeroSectors++;
      break;
    }
  }
}
const diskGzPath = path.join(snapDir, 'templeos-base.raw.gz');
const diskBrPath = path.join(snapDir, 'templeos-base.raw.br');
let diskGz, diskBr;
if (ramMb === 512 || !fs.existsSync(diskGzPath) || !fs.existsSync(diskBrPath)) {
  diskGz = zlib.gzipSync(diskBuf, { level: 9 });
  fs.writeFileSync(diskGzPath, diskGz);
  diskBr = zlib.brotliCompressSync(diskBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
  });
  fs.writeFileSync(diskBrPath, diskBr);
} else {
  diskGz = fs.readFileSync(diskGzPath);
  diskBr = fs.readFileSync(diskBrPath);
}

// Verify round-trip integrity-checked restoration in Node
console.log('Verifying integrity-checked restoration from .tosnap.gz...');
const t0 = performance.now();
const parsed = await parseSnapshot(snapGz, { verifyHash: true });
const restoredRam = new Uint8Array(ramSize);
parsed.restoreRam(restoredRam);
const restoreMs = performance.now() - t0;

// Bit-for-bit equality check against original ram.bin!
if (Buffer.compare(ramBuf, restoredRam) !== 0) {
  throw new Error('ROUND-TRIP RAM VERIFICATION FAILED: restored RAM differs from ram.bin!');
}
console.log(`Round-trip bit-for-bit RAM verification PASSED in ${restoreMs.toFixed(1)} ms!`);

const manifest = {
  formatVersion: finalHeader.formatVersion,
  createdAt: finalHeader.createdAt,
  guest: finalHeader.guest,
  snapshot: {
    file: `snapshots/templeos-v503${suffix}.tosnap`,
    gzipFile: `snapshots/templeos-v503${suffix}.tosnap.gz`,
    brotliFile: `snapshots/templeos-v503${suffix}.tosnap.br`,
    headerJsonBytes: Buffer.byteLength(JSON.stringify(finalHeader), 'utf8'),
    ramTotalBytes: ramSize,
    ramNonzeroPages: nonzeroPages,
    ramUniquePages: uniqueChunks.length,
    sparseRawBytes: snapRaw.byteLength,
    gzipBytes: snapGz.byteLength,
    brotliBytes: snapBr.byteLength,
    payloadSha256: finalHeader.payloadSha256,
    fileSha256: crypto.createHash('sha256').update(snapRaw).digest('hex'),
    gzipSha256: crypto.createHash('sha256').update(snapGz).digest('hex'),
  },
  disk: {
    file: 'disks/templeos-base.raw',
    gzipFile: 'snapshots/templeos-base.raw.gz',
    brotliFile: 'snapshots/templeos-base.raw.br',
    rawBytes: diskBuf.byteLength,
    nonzeroSectors: diskNonzeroSectors,
    nonzeroBytes: diskNonzeroSectors * 512,
    gzipBytes: diskGz.byteLength,
    brotliBytes: diskBr.byteLength,
    sha256: finalHeader.disk.sha256,
  },
  totals: {
    coldTransferGzipBytes: snapGz.byteLength + diskGz.byteLength,
    coldTransferBrotliBytes: snapBr.byteLength + diskBr.byteLength,
  },
  nodeRestoreRoundTripMs: Number(restoreMs.toFixed(2)),
};

fs.writeFileSync(path.join(snapDir, `manifest${suffix}.json`), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
