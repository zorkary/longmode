import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isoPath = process.argv[2] || path.join(rootDir, 'images', 'TempleOS.ISO');

// Published Internet Archive metadata for item TempleOS20171215 (2017-12-15 V5.03 TempleOS.ISO)
const EXPECTED = {
  size: 17350656,
  md5: '2facf5d7cfa08de4c47aede4a64cfb44',
  sha1: '411287597741d045a1860d25a15aaad2a7fc2151',
  crc32: '1430e0ab',
};

function computeCrc32(buf) {
  let table = computeCrc32.table;
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    computeCrc32.table = table;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

const data = fs.readFileSync(isoPath);
const md5 = crypto.createHash('md5').update(data).digest('hex');
const sha1 = crypto.createHash('sha1').update(data).digest('hex');
const sha256 = crypto.createHash('sha256').update(data).digest('hex');
const crc32 = computeCrc32(data);

// Inspect ISO-9660 / El Torito headers purely as bytes without mounting.
const pvd = data.subarray(0x8000, 0x8800);
const pvdIdent = pvd.subarray(1, 6).toString('ascii');
const systemId = pvd.subarray(8, 40).toString('ascii').trim();
const volumeId = pvd.subarray(40, 72).toString('ascii').trim();
const bootRec = data.subarray(0x8800, 0x9000);
const bootSpec = bootRec.subarray(7, 39).toString('ascii').replace(/\0+$/, '');

// Check RedSea boot signature in the image (TempleOS CDs use RedSea inside ISO-C / El Torito)
const redSeaIdx = data.indexOf(Buffer.from('TempleOS'));

const report = {
  path: isoPath,
  size: data.length,
  md5,
  sha1,
  sha256,
  crc32,
  iso9660: {
    pvdIdent,
    systemId,
    volumeId,
    elToritoSpec: bootSpec,
    firstTempleOsStringOffset: redSeaIdx,
  },
  verified: {
    size: data.length === EXPECTED.size,
    md5: md5 === EXPECTED.md5,
    sha1: sha1 === EXPECTED.sha1,
    crc32: crc32 === EXPECTED.crc32,
  },
};

console.log(JSON.stringify(report, null, 2));

if (!Object.values(report.verified).every(Boolean)) {
  console.error('ISO VERIFICATION FAILED');
  process.exit(1);
}
console.log('ISO VERIFICATION PASSED');
