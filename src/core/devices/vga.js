/**
 * Standard IBM VGA 640x480 16-color planar graphics device.
 *
 * Implements:
 * - Four 64 KiB video planes mapped through 0xA0000-0xAFFFF
 * - Sequencer (0x3C4/0x3C5), Graphics Controller (0x3CE/0x3CF)
 * - CRT Controller (0x3D4/0x3D5, 0x3B4/0x3B5)
 * - Attribute Controller (0x3C0/0x3C1) & Input Status 1 (0x3DA)
 * - 256-entry 6-bit RGB DAC (0x3C6-0x3C9)
 * - Write modes 0, 1, 2, 3 and Read modes 0, 1 with 4-plane latches,
 *   set/reset, data rotate, ALU ops, and bit mask.
 * - Fast 640x480x4 Uint8ClampedArray RGBA conversion.
 *
 * Reference: IBM VGA Technical Reference & OSDev VGA Hardware documentation.
 */

export const VGA_WIDTH = 640;
export const VGA_HEIGHT = 480;
export const VGA_PLANE_SIZE = 65536;
export const VGA_STRIDE = 80; // 640 / 8 bytes per scanline

// Standard IBM EGA/VGA Mode 12h 16-color DAC entries (6-bit per channel 0..63)
// Indices match default EGA palette register mappings (0..5, 20, 7, 56..63).
const DEFAULT_EGA_DAC_INDICES = [
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x14, 0x07,
  0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f,
];

// Standard 16-color 6-bit RGB values for standard VGA / TempleOS palette
const DEFAULT_16_RGB6 = [
  [0x00, 0x00, 0x00], // 0 Black
  [0x00, 0x00, 0x2a], // 1 Blue
  [0x00, 0x2a, 0x00], // 2 Green
  [0x00, 0x2a, 0x2a], // 3 Cyan
  [0x2a, 0x00, 0x00], // 4 Red
  [0x2a, 0x00, 0x2a], // 5 Magenta
  [0x2a, 0x15, 0x00], // 6 Brown
  [0x2a, 0x2a, 0x2a], // 7 Light Gray
  [0x15, 0x15, 0x15], // 8 Dark Gray
  [0x15, 0x15, 0x3f], // 9 Light Blue
  [0x15, 0x3f, 0x15], // 10 Light Green
  [0x15, 0x3f, 0x3f], // 11 Light Cyan
  [0x3f, 0x15, 0x15], // 12 Light Red
  [0x3f, 0x15, 0x3f], // 13 Light Magenta
  [0x3f, 0x3f, 0x15], // 14 Yellow
  [0x3f, 0x3f, 0x3f], // 15 White
];

function expand6To8(v) {
  const c = v & 0x3f;
  return (c << 2) | (c >>> 4);
}

export class VgaDevice {
  constructor() {
    this.width = VGA_WIDTH;
    this.height = VGA_HEIGHT;
    this.planes = new Uint8Array(VGA_PLANE_SIZE * 4);
    this.latches = new Uint8Array(4);

    // Sequencer
    this.seqIndex = 0;
    this.seq = new Uint8Array(8);

    // Graphics Controller
    this.gcIndex = 0;
    this.gc = new Uint8Array(16);

    // CRT Controller
    this.crtcIndex = 0;
    this.crtc = new Uint8Array(32);

    // Attribute Controller
    this.attrFlipFlop = false; // false = index, true = data
    this.attrIndex = 0;
    this.attr = new Uint8Array(32);

    // DAC (256 x 3, 6-bit RGB)
    this.dacMask = 0xff;
    this.dacState = 0;
    this.dacWriteIndex = 0;
    this.dacWriteComp = 0;
    this.dacReadIndex = 0;
    this.dacReadComp = 0;
    this.dac = new Uint8Array(256 * 3);

    // Misc & status
    this.miscOutput = 0xe3; // Mode 12h color CRTC @ 0x3D4
    this.featureControl = 0x00;
    this.statusTick = 0;

    // Dirty tracking & persistent RGBA backbuffer for fast incremental scanline rendering
    this.dirtyRows = new Uint8Array(VGA_HEIGHT);
    this.allDirty = true;
    this._masterRgba32 = new Uint32Array(VGA_WIDTH * VGA_HEIGHT);

    // Precomputed packed little-endian ABGR palette for fast Uint32Array fills
    this.paletteRgba32 = new Uint32Array(16);
    this.dirty = true;
    this.writeCount = 0;
    this.frameVersion = 0;
    this.guestFrameFlushes = 0;
    this._planesMaskSeen = 0;

    this.resetMode12h();
  }

  /**
   * Initialize standard 640x480 16-color Mode 12h register state with blank planes.
   */
  resetMode12h() {
    this.planes.fill(0);
    this.latches.fill(0);

    // Sequencer defaults for Mode 12h
    this.seq.fill(0);
    this.seq[0] = 0x03; // synchronous & async reset deasserted
    this.seq[1] = 0x01; // 8-dot chars
    this.seq[2] = 0x0f; // map mask: all 4 planes enabled
    this.seq[4] = 0x06; // extended memory, planar (not odd/even, not chain-4)

    // Graphics Controller defaults for Mode 12h
    this.gc.fill(0);
    this.gc[5] = 0x00; // write mode 0, read mode 0
    this.gc[6] = 0x05; // graphics mode, A0000-AFFFF (64K)
    this.gc[7] = 0x0f; // color don't care: all planes
    this.gc[8] = 0xff; // bit mask: all bits

    // CRTC defaults for 640x480
    this.crtc.fill(0);
    this.crtc[0x0c] = 0x00; // start address high
    this.crtc[0x0d] = 0x00; // start address low
    this.crtc[0x13] = 0x28; // offset = 40 words = 80 bytes/line

    // Attribute Controller defaults
    this.attrFlipFlop = false;
    this.attrIndex = 0x20; // PAS = 1 (palette enabled)
    this.attr.fill(0);
    for (let i = 0; i < 16; i++) {
      this.attr[i] = DEFAULT_EGA_DAC_INDICES[i];
    }
    this.attr[0x10] = 0x01; // graphics mode
    this.attr[0x12] = 0x0f; // color plane enable

    // DAC defaults
    this.dac.fill(0);
    for (let i = 0; i < 16; i++) {
      const idx = DEFAULT_EGA_DAC_INDICES[i];
      const [r, g, b] = DEFAULT_16_RGB6[i];
      this.dac[idx * 3] = r;
      this.dac[idx * 3 + 1] = g;
      this.dac[idx * 3 + 2] = b;
      // Also populate indices 0..15 directly in case guest maps attr[i] = i
      if (idx !== i) {
        this.dac[i * 3] = r;
        this.dac[i * 3 + 1] = g;
        this.dac[i * 3 + 2] = b;
      }
    }

    this.dacMask = 0xff;
    this.dacWriteIndex = 0;
    this.dacWriteComp = 0;
    this.dacReadIndex = 0;
    this.dacReadComp = 0;
    this.miscOutput = 0xe3;

    this._rebuildPalette(true);
    this.dirty = true;
    this.allDirty = true;
    this.writeCount = 0;
    this.guestFrameFlushes = 0;
    this._planesMaskSeen = 0;
  }

  _rebuildPalette(force = false) {
    const colorSelect = this.attr[0x14];
    const p54Mode = (this.attr[0x10] & 0x80) !== 0;
    let changed = force;
    for (let i = 0; i < 16; i++) {
      let dacIdx = this.attr[i] & 0x3f;
      if (p54Mode) {
        dacIdx = (dacIdx & 0x0f) | ((colorSelect & 0x03) << 4);
      }
      dacIdx = (dacIdx | ((colorSelect & 0x0c) << 4)) & this.dacMask;
      const r = expand6To8(this.dac[dacIdx * 3]);
      const g = expand6To8(this.dac[dacIdx * 3 + 1]);
      const b = expand6To8(this.dac[dacIdx * 3 + 2]);
      // Little-endian RGBA in Uint32Array: [R, G, B, A] -> (A<<24)|(B<<16)|(G<<8)|R
      const rgba = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
      if (this.paletteRgba32[i] !== rgba) {
        this.paletteRgba32[i] = rgba;
        changed = true;
      }
    }
    if (changed) {
      this.dirty = true;
      this.allDirty = true;
      this.frameVersion++;
    }
  }

  _markOffsetDirty(off) {
    if (off < VGA_HEIGHT * VGA_STRIDE) {
      this.dirtyRows[(off / VGA_STRIDE) | 0] = 1;
    } else {
      this.allDirty = true;
    }
    this.dirty = true;
    this.frameVersion++;
  }

  /**
   * Read 1 byte from VGA memory aperture (offset 0..0xFFFF for A0000..AFFFF).
   */
  memRead8(offset) {
    const off = offset & 0xffff;
    const p = this.planes;
    const l0 = p[off];
    const l1 = p[VGA_PLANE_SIZE + off];
    const l2 = p[VGA_PLANE_SIZE * 2 + off];
    const l3 = p[VGA_PLANE_SIZE * 3 + off];
    this.latches[0] = l0;
    this.latches[1] = l1;
    this.latches[2] = l2;
    this.latches[3] = l3;

    const readMode = (this.gc[5] >>> 3) & 1;
    if (readMode === 0) {
      return this.latches[this.gc[4] & 3];
    }

    // Read Mode 1: color compare
    const colorCompare = this.gc[2] & 0x0f;
    const colorDontCare = this.gc[7] & 0x0f;
    let match = 0xff;
    if (colorDontCare & 1) match &= (colorCompare & 1) ? l0 : (~l0 & 0xff);
    if (colorDontCare & 2) match &= (colorCompare & 2) ? l1 : (~l1 & 0xff);
    if (colorDontCare & 4) match &= (colorCompare & 4) ? l2 : (~l2 & 0xff);
    if (colorDontCare & 8) match &= (colorCompare & 8) ? l3 : (~l3 & 0xff);
    return match;
  }

  /**
   * Write 1 byte to VGA memory aperture (offset 0..0xFFFF for A0000..AFFFF).
   */
  memWrite8(offset, val) {
    const off = offset & 0xffff;
    const v = val & 0xff;
    const mapMask = this.seq[2] & 0x0f;
    if (mapMask === 0) return;

    const writeMode = this.gc[5] & 3;
    const bitMask = this.gc[8];
    const dataRotate = this.gc[3];
    const enableSr = this.gc[1] & 0x0f;
    const planes = this.planes;

    // Fast path: Mode 0, no set/reset, no rotate/ALU, full bitMask (TempleOS hot path)
    if (writeMode === 0 && enableSr === 0 && dataRotate === 0 && bitMask === 0xff) {
      let changed = false;
      if ((mapMask & 1) && planes[off] !== v) { planes[off] = v; changed = true; }
      if ((mapMask & 2) && planes[VGA_PLANE_SIZE + off] !== v) { planes[VGA_PLANE_SIZE + off] = v; changed = true; }
      if ((mapMask & 4) && planes[VGA_PLANE_SIZE * 2 + off] !== v) { planes[VGA_PLANE_SIZE * 2 + off] = v; changed = true; }
      if ((mapMask & 8) && planes[VGA_PLANE_SIZE * 3 + off] !== v) { planes[VGA_PLANE_SIZE * 3 + off] = v; changed = true; }
      this.writeCount++;
      if (changed) this._markOffsetDirty(off);
      return;
    }

    const latches = this.latches;
    if (writeMode === 1) {
      if (mapMask & 1) planes[off] = latches[0];
      if (mapMask & 2) planes[VGA_PLANE_SIZE + off] = latches[1];
      if (mapMask & 4) planes[VGA_PLANE_SIZE * 2 + off] = latches[2];
      if (mapMask & 8) planes[VGA_PLANE_SIZE * 3 + off] = latches[3];
      this.writeCount++;
      this._markOffsetDirty(off);
      return;
    }

    const sr = this.gc[0] & 0x0f;
    const rot = dataRotate & 7;
    const aluOp = (dataRotate >>> 3) & 3;
    const rotated = rot === 0 ? v : (((v >>> rot) | (v << (8 - rot))) & 0xff);

    if (writeMode === 0) {
      const invMask = (~bitMask) & 0xff;
      for (let p = 0; p < 4; p++) {
        if (!(mapMask & (1 << p))) continue;
        let data = (enableSr & (1 << p)) ? ((sr & (1 << p)) ? 0xff : 0x00) : rotated;
        const l = latches[p];
        if (aluOp === 1) data &= l;
        else if (aluOp === 2) data |= l;
        else if (aluOp === 3) data ^= l;
        planes[p * VGA_PLANE_SIZE + off] = (data & bitMask) | (l & invMask);
      }
    } else if (writeMode === 2) {
      const invMask = (~bitMask) & 0xff;
      for (let p = 0; p < 4; p++) {
        if (!(mapMask & (1 << p))) continue;
        let data = (v & (1 << p)) ? 0xff : 0x00;
        const l = latches[p];
        if (aluOp === 1) data &= l;
        else if (aluOp === 2) data |= l;
        else if (aluOp === 3) data ^= l;
        planes[p * VGA_PLANE_SIZE + off] = (data & bitMask) | (l & invMask);
      }
    } else {
      // Write Mode 3
      const effMask = rotated & bitMask;
      const invMask = (~effMask) & 0xff;
      for (let p = 0; p < 4; p++) {
        if (!(mapMask & (1 << p))) continue;
        const data = (sr & (1 << p)) ? 0xff : 0x00;
        planes[p * VGA_PLANE_SIZE + off] = (data & effMask) | (latches[p] & invMask);
      }
    }

    this.writeCount++;
    this._markOffsetDirty(off);
  }

  /**
   * Write 4 contiguous bytes (little-endian u32) to VGA aperture (0..0xFFFF).
   * Accelerates Mode 0 single/multi-plane bulk copies (e.g., 32/64-bit guest framebuffer flushes).
   */
  memWrite32(offset, val) {
    const off = offset & 0xffff;
    const mapMask = this.seq[2] & 0x0f;
    if (mapMask === 0) return;
    if (
      off <= 0xfffc &&
      (this.gc[5] & 3) === 0 &&
      (this.gc[1] & 0x0f) === 0 &&
      this.gc[3] === 0 &&
      this.gc[8] === 0xff
    ) {
      const b0 = val & 0xff;
      const b1 = (val >>> 8) & 0xff;
      const b2 = (val >>> 16) & 0xff;
      const b3 = (val >>> 24) & 0xff;
      const planes = this.planes;
      let changed = false;
      for (let p = 0; p < 4; p++) {
        if (!(mapMask & (1 << p))) continue;
        const base = p * VGA_PLANE_SIZE + off;
        if (
          planes[base] !== b0 || planes[base + 1] !== b1 ||
          planes[base + 2] !== b2 || planes[base + 3] !== b3
        ) {
          planes[base] = b0;
          planes[base + 1] = b1;
          planes[base + 2] = b2;
          planes[base + 3] = b3;
          changed = true;
        }
      }
      this.writeCount += 4;
      if (changed) {
        if (off + 3 < VGA_HEIGHT * VGA_STRIDE) {
          const r0 = (off / VGA_STRIDE) | 0;
          const r1 = ((off + 3) / VGA_STRIDE) | 0;
          this.dirtyRows[r0] = 1;
          if (r1 !== r0) this.dirtyRows[r1] = 1;
        } else {
          this.allDirty = true;
        }
        this.dirty = true;
        this.frameVersion++;
      }
      return;
    }
    this.memWrite8(off, val & 0xff);
    this.memWrite8((off + 1) & 0xffff, (val >>> 8) & 0xff);
    this.memWrite8((off + 2) & 0xffff, (val >>> 16) & 0xff);
    this.memWrite8((off + 3) & 0xffff, (val >>> 24) & 0xff);
  }

  /**
   * Port I/O read (8-bit).
   */
  ioRead8(port, virtualTimeNs = 0) {
    switch (port) {
      case 0x3c0:
        return this.attrIndex;
      case 0x3c1:
        return this.attr[this.attrIndex & 0x1f];
      case 0x3c2: // Input Status 0
        return 0x10;
      case 0x3c4:
        return this.seqIndex;
      case 0x3c5:
        return this.seq[this.seqIndex & 7];
      case 0x3c6:
        return this.dacMask;
      case 0x3c7:
        return this.dacState;
      case 0x3c8:
        return this.dacWriteIndex;
      case 0x3c9: {
        const val = this.dac[this.dacReadIndex * 3 + this.dacReadComp];
        this.dacReadComp++;
        if (this.dacReadComp >= 3) {
          this.dacReadComp = 0;
          this.dacReadIndex = (this.dacReadIndex + 1) & 0xff;
        }
        return val;
      }
      case 0x3ca:
        return this.featureControl;
      case 0x3cc:
        return this.miscOutput;
      case 0x3ce:
        return this.gcIndex;
      case 0x3cf:
        return this.gc[this.gcIndex & 0x0f];
      case 0x3b4:
      case 0x3d4:
        return this.crtcIndex;
      case 0x3b5:
      case 0x3d5:
        return this.crtc[this.crtcIndex & 0x1f];
      case 0x3ba:
      case 0x3da: {
        // Reading Input Status 1 resets Attribute Controller flip-flop to index mode
        this.attrFlipFlop = false;
        this.statusTick++;
        // Toggle VBlank (~60 Hz, 16.67ms frame, ~1.3ms retrace) and HBlank deterministically
        const framePhaseNs = virtualTimeNs % 16666667;
        const inVBlank = framePhaseNs < 1300000;
        const inHBlank = (this.statusTick & 1) !== 0;
        return (inVBlank ? 0x09 : (inHBlank ? 0x01 : 0x00));
      }
      default:
        return 0xff;
    }
  }

  /**
   * Port I/O write (8-bit).
   */
  ioWrite8(port, val) {
    const v = val & 0xff;
    switch (port) {
      case 0x3c0:
        if (!this.attrFlipFlop) {
          this.attrIndex = v;
        } else {
          const idx = this.attrIndex & 0x1f;
          const prev = this.attr[idx];
          this.attr[idx] = v;
          if (idx < 16 || idx === 0x10 || idx === 0x14) {
            this._rebuildPalette(false);
          } else if (idx === 0x12 && (prev & 0x0f) !== (v & 0x0f)) {
            this.dirty = true;
            this.allDirty = true;
            this.frameVersion++;
          }
        }
        this.attrFlipFlop = !this.attrFlipFlop;
        break;
      case 0x3c2:
        this.miscOutput = v;
        break;
      case 0x3c4:
        this.seqIndex = v;
        break;
      case 0x3c5: {
        const idx = this.seqIndex & 7;
        this.seq[idx] = v;
        if (idx === 2) {
          const m = v & 0x0f;
          // Track full 4-plane flush cycles (e.g. TempleOS GrUpdateScreen writing planes 0..3)
          if (m === 0x01 && (this._planesMaskSeen & 0x08)) {
            this.guestFrameFlushes++;
            this._planesMaskSeen = 0x01;
          } else if (m === 0x01 || m === 0x02 || m === 0x04 || m === 0x08) {
            this._planesMaskSeen |= m;
            if (this._planesMaskSeen === 0x0f && m === 0x08) {
              this.guestFrameFlushes++;
              this._planesMaskSeen = 0;
            }
          }
        }
        break;
      }
      case 0x3c6:
        if (this.dacMask !== v) {
          this.dacMask = v;
          this._rebuildPalette(false);
        }
        break;
      case 0x3c7:
        this.dacReadIndex = v;
        this.dacReadComp = 0;
        this.dacState = 0x03;
        break;
      case 0x3c8:
        this.dacWriteIndex = v;
        this.dacWriteComp = 0;
        this.dacState = 0x00;
        break;
      case 0x3c9: {
        const slot = this.dacWriteIndex * 3 + this.dacWriteComp;
        const c6 = v & 0x3f;
        const changed = this.dac[slot] !== c6;
        this.dac[slot] = c6;
        this.dacWriteComp++;
        if (this.dacWriteComp >= 3) {
          this.dacWriteComp = 0;
          this.dacWriteIndex = (this.dacWriteIndex + 1) & 0xff;
          this._rebuildPalette(false);
        } else if (changed) {
          this._rebuildPalette(false);
        }
        break;
      }
      case 0x3ce:
        this.gcIndex = v;
        break;
      case 0x3cf:
        this.gc[this.gcIndex & 0x0f] = v;
        break;
      case 0x3b4:
      case 0x3d4:
        this.crtcIndex = v;
        break;
      case 0x3b5:
      case 0x3d5: {
        const idx = this.crtcIndex & 0x1f;
        const prev = this.crtc[idx];
        this.crtc[idx] = v;
        if (idx === 0x0c || idx === 0x0d) {
          if (prev !== v) {
            this.dirty = true;
            this.allDirty = true;
            this.frameVersion++;
          }
        } else if (idx === 0x13) {
          const prevStride = (prev * 2) || VGA_STRIDE;
          const nextStride = (v * 2) || VGA_STRIDE;
          if (prevStride !== nextStride) {
            this.dirty = true;
            this.allDirty = true;
            this.frameVersion++;
          }
        }
        break;
      }
      case 0x3ba:
      case 0x3da:
        this.featureControl = v;
        break;
      default:
        break;
    }
  }

  /**
   * Synchronize dirty scanlines into the persistent 640x480 master RGBA backbuffer.
   * Returns true iff at least one visible RGBA pixel changed in `_masterRgba32`.
   */
  syncRgba() {
    const master = this._masterRgba32;
    const pal = this.paletteRgba32;
    const planes = this.planes;
    const planeMask = this.attr[0x12] & 0x0f;
    const startAddr = ((this.crtc[0x0c] << 8) | this.crtc[0x0d]) & 0xffff;
    const stride = (this.crtc[0x13] * 2) || VGA_STRIDE;
    const forceAll = this.allDirty || startAddr !== 0 || stride !== VGA_STRIDE;
    const dirtyRows = this.dirtyRows;

    const p1Off = VGA_PLANE_SIZE;
    const p2Off = VGA_PLANE_SIZE * 2;
    const p3Off = VGA_PLANE_SIZE * 3;
    const m0 = (planeMask & 1) ? 0xff : 0;
    const m1 = (planeMask & 2) ? 0xff : 0;
    const m2 = (planeMask & 4) ? 0xff : 0;
    const m3 = (planeMask & 8) ? 0xff : 0;

    let diff = 0;
    if (forceAll || this.dirty) {
      for (let y = 0; y < VGA_HEIGHT; y++) {
        if (!forceAll && dirtyRows[y] === 0) continue;
        dirtyRows[y] = 0;
        const rowBase = (startAddr + y * stride) & 0xffff;
        let dst = y * VGA_WIDTH;
        for (let col = 0; col < VGA_STRIDE; col++) {
          const off = (rowBase + col) & 0xffff;
          const b0 = planes[off] & m0;
          const b1 = planes[p1Off + off] & m1;
          const b2 = planes[p2Off + off] & m2;
          const b3 = planes[p3Off + off] & m3;

          if ((b0 | b1 | b2 | b3) === 0) {
            const c0 = pal[0];
            diff |= (master[dst] ^ c0) | (master[dst + 1] ^ c0) | (master[dst + 2] ^ c0) | (master[dst + 3] ^ c0) |
                    (master[dst + 4] ^ c0) | (master[dst + 5] ^ c0) | (master[dst + 6] ^ c0) | (master[dst + 7] ^ c0);
            master[dst] = c0; master[dst + 1] = c0; master[dst + 2] = c0; master[dst + 3] = c0;
            master[dst + 4] = c0; master[dst + 5] = c0; master[dst + 6] = c0; master[dst + 7] = c0;
          } else {
            const c0 = pal[((b0 >>> 7) & 1) | (((b1 >>> 7) & 1) << 1) | (((b2 >>> 7) & 1) << 2) | (((b3 >>> 7) & 1) << 3)];
            const c1 = pal[((b0 >>> 6) & 1) | (((b1 >>> 6) & 1) << 1) | (((b2 >>> 6) & 1) << 2) | (((b3 >>> 6) & 1) << 3)];
            const c2 = pal[((b0 >>> 5) & 1) | (((b1 >>> 5) & 1) << 1) | (((b2 >>> 5) & 1) << 2) | (((b3 >>> 5) & 1) << 3)];
            const c3 = pal[((b0 >>> 4) & 1) | (((b1 >>> 4) & 1) << 1) | (((b2 >>> 4) & 1) << 2) | (((b3 >>> 4) & 1) << 3)];
            const c4 = pal[((b0 >>> 3) & 1) | (((b1 >>> 3) & 1) << 1) | (((b2 >>> 3) & 1) << 2) | (((b3 >>> 3) & 1) << 3)];
            const c5 = pal[((b0 >>> 2) & 1) | (((b1 >>> 2) & 1) << 1) | (((b2 >>> 2) & 1) << 2) | (((b3 >>> 2) & 1) << 3)];
            const c6 = pal[((b0 >>> 1) & 1) | (((b1 >>> 1) & 1) << 1) | (((b2 >>> 1) & 1) << 2) | (((b3 >>> 1) & 1) << 3)];
            const c7 = pal[(b0 & 1)         | ((b1 & 1) << 1)         | ((b2 & 1) << 2)         | ((b3 & 1) << 3)];
            diff |= (master[dst] ^ c0) | (master[dst + 1] ^ c1) | (master[dst + 2] ^ c2) | (master[dst + 3] ^ c3) |
                    (master[dst + 4] ^ c4) | (master[dst + 5] ^ c5) | (master[dst + 6] ^ c6) | (master[dst + 7] ^ c7);
            master[dst] = c0; master[dst + 1] = c1; master[dst + 2] = c2; master[dst + 3] = c3;
            master[dst + 4] = c4; master[dst + 5] = c5; master[dst + 6] = c6; master[dst + 7] = c7;
          }
          dst += 8;
        }
      }
      this.allDirty = false;
      this.dirty = false;
    }
    return diff !== 0;
  }

  /**
   * Render current 640x480 4-plane VGA memory into RGBA Uint8ClampedArray (640*480*4).
   * Only re-decodes dirty scanlines into the persistent master backbuffer, then
   * copies into outRgba via fast native TypedArray.set.
   */
  renderRgba(outRgba) {
    const changed = this.syncRgba();
    const out32 = new Uint32Array(outRgba.buffer, outRgba.byteOffset, VGA_WIDTH * VGA_HEIGHT);
    out32.set(this._masterRgba32);
    return changed;
  }

  /**
   * Serialize registers (and optionally non-zero planes) for snapshot storage.
   */
  saveState(includePlanes = false) {
    return {
      seqIndex: this.seqIndex,
      seq: Array.from(this.seq),
      gcIndex: this.gcIndex,
      gc: Array.from(this.gc),
      crtcIndex: this.crtcIndex,
      crtc: Array.from(this.crtc),
      attrFlipFlop: this.attrFlipFlop,
      attrIndex: this.attrIndex,
      attr: Array.from(this.attr),
      dacMask: this.dacMask,
      dacWriteIndex: this.dacWriteIndex,
      dacWriteComp: this.dacWriteComp,
      dacReadIndex: this.dacReadIndex,
      dacReadComp: this.dacReadComp,
      dac: Array.from(this.dac),
      miscOutput: this.miscOutput,
      latches: Array.from(this.latches),
      planes: includePlanes ? Array.from(this.planes) : null,
    };
  }

  loadState(state) {
    this.resetMode12h();
    if (!state) return;
    this.seqIndex = state.seqIndex ?? 0;
    if (state.seq) this.seq.set(state.seq);
    this.gcIndex = state.gcIndex ?? 0;
    if (state.gc) this.gc.set(state.gc);
    this.crtcIndex = state.crtcIndex ?? 0;
    if (state.crtc) this.crtc.set(state.crtc);
    this.attrFlipFlop = Boolean(state.attrFlipFlop);
    this.attrIndex = state.attrIndex ?? 0x20;
    if (state.attr) this.attr.set(state.attr);
    this.dacMask = state.dacMask ?? 0xff;
    this.dacWriteIndex = state.dacWriteIndex ?? 0;
    this.dacWriteComp = state.dacWriteComp ?? 0;
    this.dacReadIndex = state.dacReadIndex ?? 0;
    this.dacReadComp = state.dacReadComp ?? 0;
    if (state.dac) this.dac.set(state.dac);
    this.miscOutput = state.miscOutput ?? 0xe3;
    if (state.latches) this.latches.set(state.latches);
    if (state.planes) {
      if (state.planes.length === VGA_PLANE_SIZE * 4) {
        this.planes.set(state.planes);
      } else if (state.planes.length === 38400 * 4) {
        this.planes.fill(0);
        for (let p = 0; p < 4; p++) {
          this.planes.set(
            state.planes.subarray ? state.planes.subarray(p * 38400, (p + 1) * 38400) : state.planes.slice(p * 38400, (p + 1) * 38400),
            p * VGA_PLANE_SIZE,
          );
        }
      }
    } else {
      this.planes.fill(0);
    }
    this._rebuildPalette(true);
    this.dirty = true;
    this.allDirty = true;
  }
}
