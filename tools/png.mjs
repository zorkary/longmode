import zlib from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Encode RGBA Uint8Array/Uint8ClampedArray into a PNG Buffer (zero dependencies).
 */
export function encodeRgbaToPng(rgba, width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0; // filter None
    const src = y * stride;
    for (let i = 0; i < stride; i++) {
      raw[dst + 1 + i] = rgba[src + i];
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Parse binary PPM (P6) produced by QEMU screendump into { width, height, rgba }.
 */
export function parsePpm(buf) {
  let i = 0;
  function readToken() {
    while (i < buf.length) {
      const b = buf[i];
      if (b === 35) { // '#' comment
        while (i < buf.length && buf[i] !== 10) i++;
      } else if (b === 32 || b === 9 || b === 10 || b === 13) {
        i++;
      } else {
        break;
      }
    }
    const start = i;
    while (i < buf.length) {
      const b = buf[i];
      if (b === 32 || b === 9 || b === 10 || b === 13 || b === 35) break;
      i++;
    }
    return buf.subarray(start, i).toString('ascii');
  }

  const magic = readToken();
  if (magic !== 'P6') {
    throw new Error(`Unsupported PPM magic: ${magic}`);
  }
  const width = Number(readToken());
  const height = Number(readToken());
  const maxVal = Number(readToken());
  if (maxVal !== 255) {
    throw new Error(`Unsupported PPM maxVal: ${maxVal}`);
  }
  // Exactly one whitespace byte separates header from pixel data
  i++;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba[p * 4] = buf[i + p * 3];
    rgba[p * 4 + 1] = buf[i + p * 3 + 1];
    rgba[p * 4 + 2] = buf[i + p * 3 + 2];
    rgba[p * 4 + 3] = 255;
  }
  return { width, height, rgba };
}
