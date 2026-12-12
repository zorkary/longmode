import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLAG_CF, FLAG_PF, FLAG_AF, FLAG_ZF, FLAG_SF, FLAG_OF,
  setAddFlags32, setAddFlags64, setSubFlags32, setSubFlags64,
  setIncFlags32, setDecFlags32, setLogicFlags32, setLogicFlags64,
  evalCondition,
} from '../src/core/cpu/flags.js';

test('8-bit ADD flags: overflow, carry, auxiliary carry, parity, sign, zero', () => {
  // 0x7f + 0x01 = 0x80: SF=1, OF=1, AF=1, CF=0, ZF=0, PF=0 (1 bit set -> odd)
  const f1 = setAddFlags32(0x2, 0x7f, 0x01, 0, 0x80, 1);
  assert.equal(Boolean(f1 & FLAG_SF), true);
  assert.equal(Boolean(f1 & FLAG_OF), true);
  assert.equal(Boolean(f1 & FLAG_AF), true);
  assert.equal(Boolean(f1 & FLAG_CF), false);
  assert.equal(Boolean(f1 & FLAG_ZF), false);
  assert.equal(Boolean(f1 & FLAG_PF), false);

  // 0xff + 0x01 = 0x00: CF=1, ZF=1, AF=1, PF=1 (0 bits set -> even), SF=0, OF=0
  const f2 = setAddFlags32(0x2, 0xff, 0x01, 0, 0x00, 1);
  assert.equal(Boolean(f2 & FLAG_CF), true);
  assert.equal(Boolean(f2 & FLAG_ZF), true);
  assert.equal(Boolean(f2 & FLAG_AF), true);
  assert.equal(Boolean(f2 & FLAG_PF), true);
  assert.equal(Boolean(f2 & FLAG_SF), false);
  assert.equal(Boolean(f2 & FLAG_OF), false);
});

test('64-bit ADD & SUB carry propagation across 32-bit boundary', () => {
  // 0x00000000_ffffffff + 1 = 0x00000001_00000000
  const fAdd = setAddFlags64(0x2, -1, 0, 1, 0, 0, 0, 1);
  assert.equal(Boolean(fAdd & FLAG_CF), false);
  assert.equal(Boolean(fAdd & FLAG_ZF), false);
  assert.equal(Boolean(fAdd & FLAG_SF), false);
  assert.equal(Boolean(fAdd & FLAG_OF), false);
  assert.equal(Boolean(fAdd & FLAG_AF), true);

  // 0x7fffffff_ffffffff + 1 = 0x80000000_00000000 -> signed overflow
  const fOv = setAddFlags64(0x2, -1, 0x7fffffff, 1, 0, 0, 0, -2147483648);
  assert.equal(Boolean(fOv & FLAG_OF), true);
  assert.equal(Boolean(fOv & FLAG_SF), true);
  assert.equal(Boolean(fOv & FLAG_CF), false);

  // 0 - 1 = 0xffffffff_ffffffff -> CF=1, SF=1, AF=1
  const fSub = setSubFlags64(0x2, 0, 0, 1, 0, 0, -1, -1);
  assert.equal(Boolean(fSub & FLAG_CF), true);
  assert.equal(Boolean(fSub & FLAG_SF), true);
  assert.equal(Boolean(fSub & FLAG_AF), true);
  assert.equal(Boolean(fSub & FLAG_OF), false);
});

test('INC and DEC preserve CF', () => {
  const fInc = setIncFlags32(0x2 | FLAG_CF, 0xff, 0x00, 1);
  assert.equal(Boolean(fInc & FLAG_CF), true);
  assert.equal(Boolean(fInc & FLAG_ZF), true);

  const fDec = setDecFlags32(0x2, 0x00, 0xff, 1);
  assert.equal(Boolean(fDec & FLAG_CF), false);
  assert.equal(Boolean(fDec & FLAG_SF), true);
});

test('Logic flags clear CF and OF and evaluate condition codes', () => {
  const f = setLogicFlags64(0x2 | FLAG_CF | FLAG_OF, 0, 0);
  assert.equal(Boolean(f & FLAG_CF), false);
  assert.equal(Boolean(f & FLAG_OF), false);
  assert.equal(Boolean(f & FLAG_ZF), true);
  assert.equal(evalCondition(f, 0x4), true); // JE
  assert.equal(evalCondition(f, 0x5), false); // JNE
  assert.equal(evalCondition(f, 0xe), true); // JLE
  assert.equal(evalCondition(f, 0xf), false); // JG
});

test('SUB 32-bit signed vs unsigned comparisons', () => {
  // 0x80000000 - 1 = 0x7fffffff: OF=1, SF=0, CF=0
  const f = setSubFlags32(0x2, 0x80000000, 1, 0, 0x7fffffff, 4);
  assert.equal(Boolean(f & FLAG_OF), true);
  assert.equal(Boolean(f & FLAG_SF), false);
  assert.equal(Boolean(f & FLAG_CF), false);
  assert.equal(evalCondition(f, 0xc), true);  // JL (signed: -2^31 < 1)
  assert.equal(evalCondition(f, 0x7), true);  // JA (unsigned: 2^31 > 1)
});
