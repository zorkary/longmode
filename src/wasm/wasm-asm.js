/**
 * Clean-room WebAssembly 1.0 MVP binary encoder (pure JS, zero dependencies, zero eval).
 *
 * Reference: W3C WebAssembly Core Specification, Version 1.0 (Binary Format, Ch. 5).
 */

export const VAL_I32 = 0x7f;
export const VAL_I64 = 0x7e;
export const VAL_F32 = 0x7d;
export const VAL_F64 = 0x7c;
export const BLOCK_VOID = 0x40;

export const OP = {
  UNREACHABLE: 0x00,
  NOP:         0x01,
  BLOCK:       0x02,
  LOOP:        0x03,
  IF:          0x04,
  ELSE:        0x05,
  END:         0x0b,
  BR:          0x0c,
  BR_IF:       0x0d,
  BR_TABLE:    0x0e,
  RETURN:        0x0f,
  CALL:          0x10,
  CALL_INDIRECT: 0x11,
  DROP:          0x1a,
  SELECT:      0x1b,

  LOCAL_GET:   0x20,
  LOCAL_SET:   0x21,
  LOCAL_TEE:   0x22,

  I32_LOAD:     0x28,
  I64_LOAD:     0x29,
  F32_LOAD:     0x2a,
  F64_LOAD:     0x2b,
  I32_LOAD8_S:  0x2c,
  I32_LOAD8_U:  0x2d,
  I32_LOAD16_S: 0x2e,
  I32_LOAD16_U: 0x2f,
  I64_LOAD8_S:  0x30,
  I64_LOAD8_U:  0x31,
  I64_LOAD16_S: 0x32,
  I64_LOAD16_U: 0x33,
  I64_LOAD32_S: 0x34,
  I64_LOAD32_U: 0x35,

  I32_STORE:    0x36,
  I64_STORE:    0x37,
  F32_STORE:    0x38,
  F64_STORE:    0x39,
  I32_STORE8:   0x3a,
  I32_STORE16:  0x3b,
  I64_STORE8:   0x3c,
  I64_STORE16:  0x3d,
  I64_STORE32:  0x3e,

  I32_CONST:    0x41,
  I64_CONST:    0x42,
  F64_CONST:    0x44,

  I32_EQZ:      0x45,
  I32_EQ:       0x46,
  I32_NE:       0x47,
  I32_LT_S:     0x48,
  I32_LT_U:     0x49,
  I32_GT_S:     0x4a,
  I32_GT_U:     0x4b,
  I32_LE_S:     0x4c,
  I32_LE_U:     0x4d,
  I32_GE_S:     0x4e,
  I32_GE_U:     0x4f,

  I64_EQZ:      0x50,
  I64_EQ:       0x51,
  I64_NE:       0x52,
  I64_LT_S:     0x53,
  I64_LT_U:     0x54,
  I64_GT_S:     0x55,
  I64_GT_U:     0x56,
  I64_LE_S:     0x57,
  I64_LE_U:     0x58,
  I64_GE_S:     0x59,
  I64_GE_U:     0x5a,

  F64_EQ:       0x61,
  F64_NE:       0x62,
  F64_LT:       0x63,
  F64_GT:       0x64,
  F64_LE:       0x65,
  F64_GE:       0x66,

  I32_CLZ:      0x67,
  I32_CTZ:      0x68,
  I32_POPCNT:   0x69,
  I32_ADD:      0x6a,
  I32_SUB:      0x6b,
  I32_MUL:      0x6c,
  I32_DIV_S:    0x6d,
  I32_DIV_U:    0x6e,
  I32_REM_S:    0x6f,
  I32_REM_U:    0x70,
  I32_AND:      0x71,
  I32_OR:       0x72,
  I32_XOR:      0x73,
  I32_SHL:      0x74,
  I32_SHR_S:    0x75,
  I32_SHR_U:    0x76,
  I32_ROTL:     0x77,
  I32_ROTR:     0x78,

  I64_CLZ:      0x79,
  I64_CTZ:      0x7a,
  I64_POPCNT:   0x7b,
  I64_ADD:      0x7c,
  I64_SUB:      0x7d,
  I64_MUL:      0x7e,
  I64_DIV_S:    0x7f,
  I64_DIV_U:    0x80,
  I64_REM_S:    0x81,
  I64_REM_U:    0x82,
  I64_AND:      0x83,
  I64_OR:       0x84,
  I64_XOR:      0x85,
  I64_SHL:      0x86,
  I64_SHR_S:    0x87,
  I64_SHR_U:    0x88,
  I64_ROTL:     0x89,
  I64_ROTR:     0x8a,

  F64_ABS:      0x99,
  F64_NEG:      0x9a,
  F64_CEIL:     0x9b,
  F64_FLOOR:    0x9c,
  F64_TRUNC:    0x9d,
  F64_NEAREST:  0x9e,
  F64_SQRT:     0x9f,
  F64_ADD:      0xa0,
  F64_SUB:      0xa1,
  F64_MUL:      0xa2,
  F64_DIV:      0xa3,

  I32_WRAP_I64:     0xa7,
  I32_TRUNC_F64_S:  0xaa,
  I64_EXTEND_I32_S: 0xac,
  I64_EXTEND_I32_U: 0xad,
  I64_TRUNC_F64_S:  0xb0,
  F64_CONVERT_I32_S:0xb7,
  F64_CONVERT_I64_S:0xb9,
  I64_REINTERPRET_F64: 0xbd,
  F64_REINTERPRET_I64: 0xbf,
};

export class ByteBuf {
  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(initialCap);
    this.len = 0;
  }

  _grow(need) {
    if (this.len + need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + need) cap <<= 1;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  u8(b) {
    this._grow(1);
    this.buf[this.len++] = b & 0xff;
  }

  bytes(arr) {
    this._grow(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }

  str(s) {
    const enc = new TextEncoder().encode(s);
    this.uleb(enc.length);
    this.bytes(enc);
  }

  uleb(v) {
    let x = v >>> 0;
    this._grow(5);
    while (true) {
      let b = x & 0x7f;
      x >>>= 7;
      if (x !== 0) {
        this.buf[this.len++] = b | 0x80;
      } else {
        this.buf[this.len++] = b;
        break;
      }
    }
  }

  sleb32(v) {
    let x = v | 0;
    this._grow(5);
    while (true) {
      let b = x & 0x7f;
      x >>= 7;
      if ((x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0)) {
        this.buf[this.len++] = b;
        break;
      }
      this.buf[this.len++] = b | 0x80;
    }
  }

  sleb64(lo32, hi32) {
    let lo = lo32 >>> 0;
    let hi = hi32 | 0;
    this._grow(10);
    while (true) {
      const b = lo & 0x7f;
      lo = ((lo >>> 7) | ((hi & 0x7f) << 25)) >>> 0;
      hi >>= 7;
      const done = (hi === 0 && lo === 0 && (b & 0x40) === 0) ||
                   (hi === -1 && lo === 0xffffffff && (b & 0x40) !== 0);
      if (done) {
        this.buf[this.len++] = b;
        break;
      }
      this.buf[this.len++] = b | 0x80;
    }
  }

  sleb64Num(n) {
    const lo = n | 0;
    const hi = Math.floor(n / 4294967296) | 0;
    this.sleb64(lo, hi);
  }

  i32c(v) { this.u8(OP.I32_CONST); this.sleb32(v); }
  i64c(lo, hi) { this.u8(OP.I64_CONST); this.sleb64(lo, hi); }
  i64c32(v) { const x = v | 0; this.u8(OP.I64_CONST); this.sleb64(x, x < 0 ? -1 : 0); }
  f64c(v) {
    this.u8(OP.F64_CONST);
    const ab = new ArrayBuffer(8);
    new Float64Array(ab)[0] = v;
    this.bytes(new Uint8Array(ab));
  }

  lget(idx) { this.u8(OP.LOCAL_GET); this.uleb(idx); }
  lset(idx) { this.u8(OP.LOCAL_SET); this.uleb(idx); }
  ltee(idx) { this.u8(OP.LOCAL_TEE); this.uleb(idx); }

  memOp(opcode, alignLog2, offset = 0) {
    this.u8(opcode);
    this.uleb(alignLog2);
    this.uleb(offset >>> 0);
  }

  block(bt = BLOCK_VOID) { this.u8(OP.BLOCK); this.u8(bt); }
  loop(bt = BLOCK_VOID)  { this.u8(OP.LOOP);  this.u8(bt); }
  if_(bt = BLOCK_VOID)   { this.u8(OP.IF);    this.u8(bt); }
  else_()                { this.u8(OP.ELSE); }
  end()                  { this.u8(OP.END); }
  br(depth)              { this.u8(OP.BR); this.uleb(depth); }
  brIf(depth)            { this.u8(OP.BR_IF); this.uleb(depth); }
  brTable(targets, def) {
    this.u8(OP.BR_TABLE);
    this.uleb(targets.length);
    for (let i = 0; i < targets.length; i++) this.uleb(targets[i]);
    this.uleb(def);
  }
  callIndirect(typeIdx) {
    this.u8(OP.CALL_INDIRECT);
    this.uleb(typeIdx);
    this.u8(0x00);
  }

  toUint8Array() {
    return this.buf.slice(0, this.len);
  }
}

function encodeSection(id, payloadBytes) {
  const sec = new ByteBuf(payloadBytes.length + 8);
  sec.u8(id);
  sec.uleb(payloadBytes.length);
  sec.bytes(payloadBytes);
  return sec.toUint8Array();
}

/**
 * Build a valid single-function WebAssembly 1.0 module importing `env.mem`
 * and exporting a single function `run(params...) -> results`.
 */
export function buildSingleFuncWasmModule({
  memPagesMin,
  memPagesMax = memPagesMin,
  params = [],
  results = [],
  locals = [], // array of { count, type }
  bodyBytes,
  exportName = 'run',
}) {
  const out = new ByteBuf(bodyBytes.length + 256);
  // Magic + version 1
  out.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  // 1. Type section
  const typeSec = new ByteBuf(64);
  typeSec.uleb(1); // 1 type
  typeSec.u8(0x60);
  typeSec.uleb(params.length);
  for (const p of params) typeSec.u8(p);
  typeSec.uleb(results.length);
  for (const r of results) typeSec.u8(r);
  out.bytes(encodeSection(1, typeSec.toUint8Array()));

  // 2. Import section: env.mem
  const impSec = new ByteBuf(64);
  impSec.uleb(1);
  impSec.str('env');
  impSec.str('mem');
  impSec.u8(0x02); // memory import
  if (memPagesMax !== null && memPagesMax !== undefined) {
    impSec.u8(0x01); // has max
    impSec.uleb(memPagesMin);
    impSec.uleb(memPagesMax);
  } else {
    impSec.u8(0x00);
    impSec.uleb(memPagesMin);
  }
  out.bytes(encodeSection(2, impSec.toUint8Array()));

  // 3. Function section
  const funcSec = new ByteBuf(8);
  funcSec.uleb(1);
  funcSec.uleb(0); // type index 0
  out.bytes(encodeSection(3, funcSec.toUint8Array()));

  // 7. Export section
  const expSec = new ByteBuf(32);
  expSec.uleb(1);
  expSec.str(exportName);
  expSec.u8(0x00); // func
  expSec.uleb(0);  // func index 0
  out.bytes(encodeSection(7, expSec.toUint8Array()));

  // 10. Code section
  const fnBody = new ByteBuf(bodyBytes.length + 64);
  const nonZeroLocals = locals.filter((l) => l.count > 0);
  fnBody.uleb(nonZeroLocals.length);
  for (const l of nonZeroLocals) {
    fnBody.uleb(l.count);
    fnBody.u8(l.type);
  }
  fnBody.bytes(bodyBytes);
  fnBody.u8(OP.END);
  const fnBytes = fnBody.toUint8Array();

  const codeSec = new ByteBuf(fnBytes.length + 16);
  codeSec.uleb(1);
  codeSec.uleb(fnBytes.length);
  codeSec.bytes(fnBytes);
  out.bytes(encodeSection(10, codeSec.toUint8Array()));

  return out.toUint8Array();
}

/**
 * Build a valid multi-function WebAssembly 1.0 module importing `env.mem`,
 * optional `tableImport` ({ module, name, min, max }), optional `importedFuncs`
 * ([{ module, name, params, results }]), optional `extraTypes` ([{ params, results }]),
 * and local `funcs` ([{ params, results, locals, bodyBytes, exportName? }]).
 */
export function buildWasmModule({
  memPagesMin,
  memPagesMax = memPagesMin,
  tableImport = null,
  importedFuncs = [],
  extraTypes = [],
  funcs = [],
}) {
  const out = new ByteBuf(4096);
  out.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  const allTypes = [...importedFuncs, ...funcs, ...extraTypes];

  // 1. Type section
  const typeSec = new ByteBuf(128);
  typeSec.uleb(allTypes.length);
  for (const fn of allTypes) {
    const params = fn.params || [];
    const results = fn.results || [];
    typeSec.u8(0x60);
    typeSec.uleb(params.length);
    for (const p of params) typeSec.u8(p);
    typeSec.uleb(results.length);
    for (const r of results) typeSec.u8(r);
  }
  out.bytes(encodeSection(1, typeSec.toUint8Array()));

  // 2. Import section: env.mem + optional tableImport + optional importedFuncs
  const impSec = new ByteBuf(128);
  const impCount = 1 + (tableImport ? 1 : 0) + importedFuncs.length;
  impSec.uleb(impCount);
  impSec.str('env');
  impSec.str('mem');
  impSec.u8(0x02);
  if (memPagesMax !== null && memPagesMax !== undefined) {
    impSec.u8(0x01);
    impSec.uleb(memPagesMin);
    impSec.uleb(memPagesMax);
  } else {
    impSec.u8(0x00);
    impSec.uleb(memPagesMin);
  }
  if (tableImport) {
    impSec.str(tableImport.module || 'env');
    impSec.str(tableImport.name || 'tbl');
    impSec.u8(0x01); // table import
    impSec.u8(0x70); // funcref
    if (tableImport.max !== null && tableImport.max !== undefined) {
      impSec.u8(0x01);
      impSec.uleb(tableImport.min);
      impSec.uleb(tableImport.max);
    } else {
      impSec.u8(0x00);
      impSec.uleb(tableImport.min);
    }
  }
  for (let i = 0; i < importedFuncs.length; i++) {
    const fn = importedFuncs[i];
    impSec.str(fn.module || 'env');
    impSec.str(fn.name);
    impSec.u8(0x00); // func import
    impSec.uleb(i);
  }
  out.bytes(encodeSection(2, impSec.toUint8Array()));

  // 3. Function section
  const funcSec = new ByteBuf(64);
  funcSec.uleb(funcs.length);
  for (let i = 0; i < funcs.length; i++) funcSec.uleb(importedFuncs.length + i);
  out.bytes(encodeSection(3, funcSec.toUint8Array()));

  // 7. Export section
  const exported = funcs.map((fn, idx) => ({ name: fn.exportName, idx: importedFuncs.length + idx })).filter(e => e.name);
  if (exported.length > 0) {
    const expSec = new ByteBuf(64);
    expSec.uleb(exported.length);
    for (const e of exported) {
      expSec.str(e.name);
      expSec.u8(0x00);
      expSec.uleb(e.idx);
    }
    out.bytes(encodeSection(7, expSec.toUint8Array()));
  }

  // 10. Code section
  const codeSec = new ByteBuf(4096);
  codeSec.uleb(funcs.length);
  for (const fn of funcs) {
    const fnBody = new ByteBuf(fn.bodyBytes.length + 64);
    const nonZeroLocals = (fn.locals || []).filter(l => l.count > 0);
    fnBody.uleb(nonZeroLocals.length);
    for (const l of nonZeroLocals) {
      fnBody.uleb(l.count);
      fnBody.u8(l.type);
    }
    fnBody.bytes(fn.bodyBytes);
    fnBody.u8(OP.END);
    const fnBytes = fnBody.toUint8Array();
    codeSec.uleb(fnBytes.length);
    codeSec.bytes(fnBytes);
  }
  out.bytes(encodeSection(10, codeSec.toUint8Array()));

  return out.toUint8Array();
}
