import test from 'node:test';
import assert from 'node:assert/strict';
import { X87Fpu, decodeFloat80, encodeFloat80, FSW_C0, FSW_C2, FSW_C3 } from '../src/core/cpu/x87.js';

test('80-bit extended float encode/decode round-trips normals, negatives, zero, inf, NaN', () => {
  for (const val of [0, 1, -1, 3.141592653589793, -123456.789, 1e-200, 1e200, Infinity, -Infinity]) {
    const enc = encodeFloat80(val);
    const mant = (BigInt(enc.mid >>> 0) << 32n) | BigInt(enc.lo >>> 0);
    const dec = decodeFloat80(mant, enc.hi16);
    assert.equal(dec, val, `round-trip failed for ${val}`);
  }
  const encNan = encodeFloat80(NaN);
  const decNan = decodeFloat80((BigInt(encNan.mid >>> 0) << 32n) | BigInt(encNan.lo >>> 0), encNan.hi16);
  assert.ok(Number.isNaN(decNan));
});

test('x87 stack push/pop, TOP wraparound, and FCW rounding modes', () => {
  const fpu = new X87Fpu();
  assert.equal(fpu.top, 0);
  fpu.push(2.5);
  assert.equal(fpu.top, 7);
  fpu.push(3.5);
  assert.equal(fpu.top, 6);
  assert.equal(fpu.st(0), 3.5);
  assert.equal(fpu.st(1), 2.5);

  // Nearest-even rounding (RC=00)
  fpu.fcw = 0x037f;
  assert.equal(fpu.roundToInt(2.5), 2);
  assert.equal(fpu.roundToInt(3.5), 4);
  assert.equal(fpu.roundToInt(-2.5), -2);

  // Floor (RC=01)
  fpu.fcw = 0x077f;
  assert.equal(fpu.roundToInt(2.9), 2);
  assert.equal(fpu.roundToInt(-2.1), -3);

  // Ceil (RC=10)
  fpu.fcw = 0x0b7f;
  assert.equal(fpu.roundToInt(2.1), 3);
  assert.equal(fpu.roundToInt(-2.9), -2);

  // Trunc (RC=11)
  fpu.fcw = 0x0f7f;
  assert.equal(fpu.roundToInt(2.9), 2);
  assert.equal(fpu.roundToInt(-2.9), -2);

  assert.equal(fpu.pop(), 3.5);
  assert.equal(fpu.pop(), 2.5);
  assert.equal(fpu.top, 0);
});

test('x87 comparisons set C0/C2/C3 and FCOMI flags accurately', () => {
  const fpu = new X87Fpu();
  fpu.compareToFsw(1.0, 2.0);
  assert.equal(Boolean(fpu.fsw & FSW_C0), true);
  assert.equal(Boolean(fpu.fsw & FSW_C3), false);

  fpu.compareToFsw(2.0, 2.0);
  assert.equal(Boolean(fpu.fsw & FSW_C3), true);
  assert.equal(Boolean(fpu.fsw & FSW_C0), false);

  fpu.compareToFsw(NaN, 1.0);
  assert.equal(Boolean(fpu.fsw & (FSW_C0 | FSW_C2 | FSW_C3)), true);

  assert.deepEqual(fpu.compareToFlags(1.0, 2.0), { zf: 0, pf: 0, cf: 1 });
  assert.deepEqual(fpu.compareToFlags(2.0, 2.0), { zf: 1, pf: 0, cf: 0 });
  assert.deepEqual(fpu.compareToFlags(3.0, 2.0), { zf: 0, pf: 0, cf: 0 });
  assert.deepEqual(fpu.compareToFlags(NaN, 2.0), { zf: 1, pf: 1, cf: 1 });
});
