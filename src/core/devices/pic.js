/**
 * Dual Intel 8259A Programmable Interrupt Controller (Master + Slave).
 *
 * Ports:
 * - Master: 0x20 (command / IRR / ISR), 0x21 (data / IMR)
 * - Slave:  0xA0 (command / IRR / ISR), 0xA1 (data / IMR)
 * - Edge/Level Control (ELCR): 0x4D0 (master), 0x4D1 (slave)
 *
 * Reference: Intel 8259A Datasheet & OSDev 8259 PIC documentation.
 */

class Pic8259 {
  constructor(defaultBase) {
    this.irqBase = defaultBase;
    this.irr = 0x00;
    this.imr = 0xff;
    this.isr = 0x00;
    this.elcr = 0x00;
    this.readIsr = false;
    this.icwStep = 0;
    this.icwExpect = 0;
    this.icw4Needed = false;
    this.autoEoi = false;
    this.specialMask = false;
    this.priorityBase = 0;
    this.lineState = 0x00;
  }

  reset(defaultBase) {
    this.irqBase = defaultBase;
    this.irr = 0x00;
    this.imr = 0x00;
    this.isr = 0x00;
    this.readIsr = false;
    this.icwStep = 0;
    this.icwExpect = 0;
    this.icw4Needed = false;
    this.autoEoi = false;
    this.specialMask = false;
    this.priorityBase = 0;
    this.lineState = 0x00;
  }

  setIrq(line, level) {
    const bit = 1 << (line & 7);
    if (level) {
      // Edge-triggered: latch on rising edge; level-triggered: latch while high
      if ((this.elcr & bit) || !(this.lineState & bit)) {
        this.irr |= bit;
      }
      this.lineState |= bit;
    } else {
      this.lineState &= ~bit;
      if (this.elcr & bit) {
        this.irr &= ~bit;
      }
    }
  }

  highestPendingIrq() {
    const active = this.irr & (~this.imr & 0xff);
    if (active === 0) return -1;

    // Check highest-priority bit already in service (unless special mask mode)
    for (let i = 0; i < 8; i++) {
      const irq = (this.priorityBase + i) & 7;
      const bit = 1 << irq;
      if (!this.specialMask && (this.isr & bit)) {
        return -1; // Higher or equal priority IRQ still in service
      }
      if (active & bit) {
        return irq;
      }
    }
    return -1;
  }

  acknowledge(irq) {
    const bit = 1 << (irq & 7);
    if (!(this.elcr & bit)) {
      this.irr &= ~bit;
    }
    if (!this.autoEoi) {
      this.isr |= bit;
    }
    return (this.irqBase + irq) & 0xff;
  }

  writeCmd(val) {
    const v = val & 0xff;
    if (v & 0x10) {
      // ICW1: begin initialization sequence
      this.icwStep = 1;
      this.icw4Needed = (v & 0x01) !== 0;
      this.icwExpect = this.icw4Needed ? 3 : 2;
      this.imr = 0x00;
      this.isr = 0x00;
      this.irr = 0x00;
      this.readIsr = false;
      this.priorityBase = 0;
      return;
    }
    if ((v & 0x18) === 0x08) {
      // OCW3
      if (v & 0x02) {
        this.readIsr = (v & 0x01) !== 0;
      }
      if (v & 0x40) {
        this.specialMask = (v & 0x20) !== 0;
      }
      return;
    }
    // OCW2: EOI commands
    const cmd = (v >>> 5) & 7;
    if (cmd === 1) {
      // Non-specific EOI: clear highest priority bit in ISR
      for (let i = 0; i < 8; i++) {
        const irq = (this.priorityBase + i) & 7;
        const bit = 1 << irq;
        if (this.isr & bit) {
          this.isr &= ~bit;
          break;
        }
      }
    } else if (cmd === 3) {
      // Specific EOI
      this.isr &= ~(1 << (v & 7));
    } else if (cmd === 5) {
      // Rotate on non-specific EOI
      for (let i = 0; i < 8; i++) {
        const irq = (this.priorityBase + i) & 7;
        const bit = 1 << irq;
        if (this.isr & bit) {
          this.isr &= ~bit;
          this.priorityBase = (irq + 1) & 7;
          break;
        }
      }
    } else if (cmd === 6) {
      // Set priority
      this.priorityBase = ((v & 7) + 1) & 7;
    } else if (cmd === 7) {
      // Rotate on specific EOI
      const irq = v & 7;
      this.isr &= ~(1 << irq);
      this.priorityBase = (irq + 1) & 7;
    }
  }

  writeData(val) {
    const v = val & 0xff;
    if (this.icwStep === 1) {
      // ICW2: interrupt vector base
      this.irqBase = v & 0xf8;
      this.icwStep = 2;
    } else if (this.icwStep === 2) {
      // ICW3: cascade wiring
      this.icwStep = this.icw4Needed ? 3 : 0;
    } else if (this.icwStep === 3) {
      // ICW4
      this.autoEoi = (v & 0x02) !== 0;
      this.icwStep = 0;
    } else {
      // OCW1: IMR
      this.imr = v;
    }
  }

  readCmd() {
    return this.readIsr ? this.isr : this.irr;
  }

  readData() {
    return this.imr;
  }
}

export class DualPic {
  constructor() {
    this.master = new Pic8259(0x20);
    this.slave = new Pic8259(0x28);
    this.irqCounts = new Uint32Array(16);
    this.irqPending = false;
  }

  reset() {
    this.master.reset(0x20);
    this.slave.reset(0x28);
    this.irqCounts.fill(0);
    this.irqPending = false;
  }

  _refreshPending() {
    const slavePending = this.slave.highestPendingIrq() >= 0;
    this.master.setIrq(2, slavePending);
    this.irqPending = this.master.highestPendingIrq() >= 0;
  }

  _updateCascade() {
    this._refreshPending();
  }

  raiseIrq(irq) {
    if (irq < 0 || irq > 15) return;
    if (irq < 8) {
      this.master.setIrq(irq, true);
      this.irqPending = this.master.highestPendingIrq() >= 0;
    } else {
      this.slave.setIrq(irq - 8, true);
      this._refreshPending();
    }
  }

  lowerIrq(irq) {
    if (irq < 0 || irq > 15) return;
    if (irq < 8) {
      this.master.setIrq(irq, false);
      this.irqPending = this.master.highestPendingIrq() >= 0;
    } else {
      this.slave.setIrq(irq - 8, false);
      this._refreshPending();
    }
  }

  pulseIrq(irq) {
    this.lowerIrq(irq);
    this.raiseIrq(irq);
    this.lowerIrq(irq);
  }

  hasPendingInterrupt() {
    return this.irqPending;
  }

  /**
   * Acknowledge and return the highest-priority pending interrupt vector, or -1.
   */
  acknowledgeInterrupt() {
    this._refreshPending();
    const mIrq = this.master.highestPendingIrq();
    if (mIrq < 0) {
      this.irqPending = false;
      return -1;
    }

    if (mIrq === 2) {
      this.master.acknowledge(2);
      const sIrq = this.slave.highestPendingIrq();
      if (sIrq >= 0) {
        this.irqCounts[8 + sIrq]++;
        const vec = this.slave.acknowledge(sIrq);
        this._refreshPending();
        return vec;
      }
      this._refreshPending();
      // Spurious slave IRQ7
      return (this.slave.irqBase + 7) & 0xff;
    }

    this.irqCounts[mIrq]++;
    const vec = this.master.acknowledge(mIrq);
    this._refreshPending();
    return vec;
  }

  ioRead8(port) {
    switch (port) {
      case 0x20: return this.master.readCmd();
      case 0x21: return this.master.readData();
      case 0xa0: return this.slave.readCmd();
      case 0xa1: return this.slave.readData();
      case 0x4d0: return this.master.elcr;
      case 0x4d1: return this.slave.elcr;
      default: return 0xff;
    }
  }

  ioWrite8(port, val) {
    switch (port) {
      case 0x20: this.master.writeCmd(val); this._refreshPending(); break;
      case 0x21: this.master.writeData(val); this._refreshPending(); break;
      case 0xa0: this.slave.writeCmd(val); this._refreshPending(); break;
      case 0xa1: this.slave.writeData(val); this._refreshPending(); break;
      case 0x4d0: this.master.elcr = val & 0xff; break;
      case 0x4d1: this.slave.elcr = val & 0xff; break;
      default: break;
    }
  }

  saveState() {
    return {
      master: {
        irqBase: this.master.irqBase,
        irr: this.master.irr,
        imr: this.master.imr,
        isr: this.master.isr,
        elcr: this.master.elcr,
        priorityBase: this.master.priorityBase,
        autoEoi: this.master.autoEoi,
        specialMask: this.master.specialMask,
      },
      slave: {
        irqBase: this.slave.irqBase,
        irr: this.slave.irr,
        imr: this.slave.imr,
        isr: this.slave.isr,
        elcr: this.slave.elcr,
        priorityBase: this.slave.priorityBase,
        autoEoi: this.slave.autoEoi,
        specialMask: this.slave.specialMask,
      },
    };
  }

  loadState(state) {
    if (!state) {
      this.reset();
      return;
    }
    for (const [key, pic] of [['master', this.master], ['slave', this.slave]]) {
      const s = state[key];
      if (!s) continue;
      pic.irqBase = s.irqBase ?? pic.irqBase;
      pic.irr = s.irr ?? 0;
      pic.imr = s.imr ?? 0;
      pic.isr = s.isr ?? 0;
      pic.elcr = s.elcr ?? 0;
      pic.priorityBase = s.priorityBase ?? 0;
      pic.autoEoi = Boolean(s.autoEoi);
      pic.specialMask = Boolean(s.specialMask);
      pic.icwStep = 0;
      pic.lineState = 0;
    }
    this.irqCounts.fill(0);
    this._updateCascade();
  }
}
