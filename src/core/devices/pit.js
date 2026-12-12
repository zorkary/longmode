/**
 * Intel 8254 Programmable Interval Timer (PIT) + Port 0x61 PC Speaker control.
 *
 * Ports:
 * - 0x40: Channel 0 data (system timer -> IRQ0)
 * - 0x41: Channel 1 data (legacy DRAM refresh)
 * - 0x42: Channel 2 data (PC speaker tone generator)
 * - 0x43: Mode/Command register
 * - 0x61: System Control Port B (speaker gate bit 0, speaker data bit 1)
 *
 * Input oscillator frequency: 1,193,182 Hz (exact NTSC / 3 = 1193181.666... Hz).
 * Reference: Intel 8254 Datasheet & OSDev PIT documentation.
 */

export const PIT_FREQ_HZ = 1193182;

class PitChannel {
  constructor(initialReload = 0) {
    this.reload = initialReload; // 0 means 65536
    this.accessMode = 3; // 1=lo, 2=hi, 3=lo+hi
    this.mode = 2; // rate generator
    this.bcd = false;
    this.latchVal = 0;
    this.latched = false;
    this.readHi = false;
    this.writeHi = false;
    this.writeLoBuf = 0;
    this.startTimeNs = 0;
  }

  get effectiveDivisor() {
    return this.reload === 0 ? 65536 : this.reload;
  }

  get periodNs() {
    return (this.effectiveDivisor * 1e9) / PIT_FREQ_HZ;
  }

  currentCount(nowNs) {
    const div = this.effectiveDivisor;
    const elapsedTicks = Math.floor(((nowNs - this.startTimeNs) * PIT_FREQ_HZ) / 1e9);
    if (elapsedTicks <= 0) return div & 0xffff;
    const rem = div - (elapsedTicks % div);
    return rem === 65536 ? 0 : (rem & 0xffff);
  }
}

export class PitDevice {
  constructor({ onIrq0 = null, onSpeakerChange = null } = {}) {
    this.onIrq0 = onIrq0;
    this.onSpeakerChange = onSpeakerChange;
    this.channels = [
      new PitChannel(1193), // Channel 0 (~1000.15 Hz default for TempleOS; overridden by snapshot/guest)
      new PitChannel(18),
      new PitChannel(0),
    ];
    this.port61 = 0x00;
    this.nextIrq0Ns = 0;
    this.irq0FiredCount = 0;
    this._lastSpeakerEnabled = false;
    this._lastSpeakerHz = 0;
  }

  reset(nowNs = 0, ch0Reload = 1193) {
    this.channels[0] = new PitChannel(ch0Reload);
    this.channels[0].startTimeNs = nowNs;
    this.channels[1] = new PitChannel(18);
    this.channels[1].startTimeNs = nowNs;
    this.channels[2] = new PitChannel(0);
    this.channels[2].startTimeNs = nowNs;
    this.port61 = 0x00;
    this.nextIrq0Ns = nowNs + this.channels[0].periodNs;
    this.irq0FiredCount = 0;
    this._emitSpeaker(true);
  }

  getSpeakerState() {
    const enabled = (this.port61 & 0x03) === 0x03;
    const div = this.channels[2].effectiveDivisor;
    const hz = enabled && div > 0 ? PIT_FREQ_HZ / div : 0;
    return { enabled, hz };
  }

  _emitSpeaker(force = false) {
    const { enabled, hz } = this.getSpeakerState();
    const roundedHz = enabled ? Math.round(hz * 100) / 100 : 0;
    if (force || enabled !== this._lastSpeakerEnabled || roundedHz !== this._lastSpeakerHz) {
      this._lastSpeakerEnabled = enabled;
      this._lastSpeakerHz = roundedHz;
      if (this.onSpeakerChange) {
        this.onSpeakerChange({ enabled, hz: roundedHz });
      }
    }
  }

  getNextIrq0TimeNs() {
    return this.nextIrq0Ns;
  }

  /**
   * Advance timer state to virtualTimeNs and fire IRQ0 if due.
   * Caps catch-up bursts cleanly to avoid interrupt storms on large jumps.
   */
  advanceTo(nowNs) {
    if (nowNs < this.nextIrq0Ns) return 0;
    const period = this.channels[0].periodNs;
    let ticks = 0;
    while (this.nextIrq0Ns <= nowNs) {
      this.nextIrq0Ns += period;
      ticks++;
      this.irq0FiredCount++;
      if (this.onIrq0) {
        this.onIrq0();
      }
      // Deliver one IRQ0 edge per advance burst; keep schedule aligned if far behind
      if (ticks >= 1 && nowNs - this.nextIrq0Ns > period * 8) {
        const skip = Math.floor((nowNs - this.nextIrq0Ns) / period);
        this.nextIrq0Ns += skip * period;
      }
      break;
    }
    return ticks;
  }

  ioRead8(port, nowNs = 0) {
    if (port === 0x61) {
      // Bit 4 toggles at ~15.085 kHz (DRAM refresh); Bit 5 reflects channel 2 output
      const refreshBit = (Math.floor(nowNs / 15085) & 1) << 4;
      const ch2 = this.channels[2];
      const ch2Out = (this.port61 & 1) ? ((ch2.currentCount(nowNs) > (ch2.effectiveDivisor >>> 1)) ? 0x20 : 0) : 0x20;
      return (this.port61 & 0x0f) | refreshBit | ch2Out;
    }
    if (port >= 0x40 && port <= 0x42) {
      const ch = this.channels[port - 0x40];
      const val = ch.latched ? ch.latchVal : ch.currentCount(nowNs);
      if (ch.accessMode === 1) {
        ch.latched = false;
        return val & 0xff;
      }
      if (ch.accessMode === 2) {
        ch.latched = false;
        return (val >>> 8) & 0xff;
      }
      // Access mode 3: lobyte then hibyte
      if (!ch.readHi) {
        ch.readHi = true;
        return val & 0xff;
      }
      ch.readHi = false;
      ch.latched = false;
      return (val >>> 8) & 0xff;
    }
    return 0xff;
  }

  ioWrite8(port, val, nowNs = 0) {
    const v = val & 0xff;
    if (port === 0x61) {
      this.port61 = v & 0x0f;
      this._emitSpeaker(false);
      return;
    }
    if (port === 0x43) {
      const chIdx = (v >>> 6) & 3;
      if (chIdx === 3) {
        // Read-Back command (8254)
        const latchCount = (v & 0x20) === 0;
        if (latchCount) {
          for (let c = 0; c < 3; c++) {
            if (v & (2 << c)) {
              this.channels[c].latchVal = this.channels[c].currentCount(nowNs);
              this.channels[c].latched = true;
              this.channels[c].readHi = false;
            }
          }
        }
        return;
      }
      const ch = this.channels[chIdx];
      const access = (v >>> 4) & 3;
      if (access === 0) {
        // Counter Latch command
        ch.latchVal = ch.currentCount(nowNs);
        ch.latched = true;
        ch.readHi = false;
      } else {
        ch.accessMode = access;
        ch.mode = (v >>> 1) & 7;
        if (ch.mode === 6) ch.mode = 2;
        if (ch.mode === 7) ch.mode = 3;
        ch.bcd = (v & 1) !== 0;
        ch.readHi = false;
        ch.writeHi = false;
        ch.latched = false;
      }
      return;
    }
    if (port >= 0x40 && port <= 0x42) {
      const chIdx = port - 0x40;
      const ch = this.channels[chIdx];
      let completed = false;
      if (ch.accessMode === 1) {
        ch.reload = (ch.reload & 0xff00) | v;
        completed = true;
      } else if (ch.accessMode === 2) {
        ch.reload = (ch.reload & 0x00ff) | (v << 8);
        completed = true;
      } else {
        if (!ch.writeHi) {
          ch.writeLoBuf = v;
          ch.writeHi = true;
        } else {
          ch.reload = ch.writeLoBuf | (v << 8);
          ch.writeHi = false;
          completed = true;
        }
      }
      if (completed) {
        ch.startTimeNs = nowNs;
        if (chIdx === 0) {
          this.nextIrq0Ns = nowNs + ch.periodNs;
        } else if (chIdx === 2) {
          this._emitSpeaker(false);
        }
      }
    }
  }

  saveState() {
    return {
      ch0Reload: this.channels[0].reload,
      ch0Mode: this.channels[0].mode,
      ch2Reload: this.channels[2].reload,
      ch2Mode: this.channels[2].mode,
      port61: this.port61,
    };
  }

  loadState(state, nowNs = 0) {
    this.reset(nowNs, state?.ch0Reload ?? 1193);
    if (state) {
      this.channels[0].mode = state.ch0Mode ?? 2;
      this.channels[2].reload = state.ch2Reload ?? 0;
      this.channels[2].mode = state.ch2Mode ?? 3;
      this.port61 = state.port61 ?? 0;
      this._emitSpeaker(true);
    }
  }
}
