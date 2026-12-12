/**
 * Motorola MC146818 CMOS RAM & Real-Time Clock (RTC).
 *
 * Ports:
 * - 0x70: CMOS index (bits 0..6) + NMI disable (bit 7)
 * - 0x71: CMOS data read/write
 *
 * Supports deterministic virtual time (for tests) and host wall-clock sync
 * (for interactive mode).
 *
 * Reference: MC146818 Datasheet & OSDev CMOS documentation.
 */

function toBcd(n) {
  return (((Math.floor(n / 10) % 10) << 4) | (n % 10)) & 0xff;
}

export class RtcDevice {
  constructor({
    deterministic = true,
    baseEpochMs = Date.UTC(2026, 0, 1, 0, 0, 0),
  } = {}) {
    this.deterministic = deterministic;
    this.baseEpochMs = baseEpochMs;
    this.index = 0;
    this.nmiDisabled = false;
    this.cmos = new Uint8Array(128);
    this.reset();
  }

  reset() {
    this.index = 0;
    this.nmiDisabled = false;
    this.cmos.fill(0);
    // Status Register A: 32.768 kHz divider, 1024 Hz rate, UIP = 0
    this.cmos[0x0a] = 0x26;
    // Status Register B: 24-hour mode (bit 1), BCD format (bit 2 = 0)
    this.cmos[0x0b] = 0x02;
    // Status Register C: no pending flags
    this.cmos[0x0c] = 0x00;
    // Status Register D: valid RAM and time (bit 7 = 1)
    this.cmos[0x0d] = 0x80;
  }

  _currentDate(virtualTimeNs) {
    const ms = this.deterministic
      ? this.baseEpochMs + Math.floor(virtualTimeNs / 1e6)
      : Date.now();
    return new Date(ms);
  }

  _encodeTimeField(val) {
    const binaryMode = (this.cmos[0x0b] & 0x04) !== 0;
    return binaryMode ? (val & 0xff) : toBcd(val);
  }

  ioWrite8(port, val) {
    const v = val & 0xff;
    if (port === 0x70) {
      this.index = v & 0x7f;
      this.nmiDisabled = (v & 0x80) !== 0;
    } else if (port === 0x71) {
      if (this.index === 0x0c || this.index === 0x0d) return; // read-only
      this.cmos[this.index] = v;
    }
  }

  ioRead8(port, virtualTimeNs = 0) {
    if (port !== 0x71) return 0xff;
    const idx = this.index;
    const d = this._currentDate(virtualTimeNs);
    const is24h = (this.cmos[0x0b] & 0x02) !== 0;

    switch (idx) {
      case 0x00: return this._encodeTimeField(d.getUTCSeconds());
      case 0x02: return this._encodeTimeField(d.getUTCMinutes());
      case 0x04: {
        const h = d.getUTCHours();
        if (is24h) return this._encodeTimeField(h);
        const h12 = (h % 12) || 12;
        return this._encodeTimeField(h12) | (h >= 12 ? 0x80 : 0);
      }
      case 0x06: return this._encodeTimeField(d.getUTCDay() + 1); // 1=Sun..7=Sat
      case 0x07: return this._encodeTimeField(d.getUTCDate());
      case 0x08: return this._encodeTimeField(d.getUTCMonth() + 1);
      case 0x09: return this._encodeTimeField(d.getUTCFullYear() % 100);
      case 0x32: return this._encodeTimeField(Math.floor(d.getUTCFullYear() / 100));
      case 0x0a: return this.cmos[0x0a] & 0x7f; // UIP=0
      case 0x0c: {
        const c = this.cmos[0x0c];
        this.cmos[0x0c] = 0;
        return c;
      }
      case 0x0d: return 0x80;
      default: return this.cmos[idx];
    }
  }

  saveState() {
    return {
      index: this.index,
      baseEpochMs: this.baseEpochMs,
      cmos: Array.from(this.cmos),
    };
  }

  loadState(state) {
    this.reset();
    if (!state) return;
    this.index = state.index ?? 0;
    if (typeof state.baseEpochMs === 'number') this.baseEpochMs = state.baseEpochMs;
    if (state.cmos) this.cmos.set(state.cmos);
  }
}
