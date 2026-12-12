/**
 * Intel 8042 PS/2 Keyboard & Mouse Controller.
 *
 * Ports:
 * - 0x60: Data port (read/write)
 * - 0x64: Status register (read) / Command register (write)
 *
 * IRQs:
 * - IRQ1: PS/2 Keyboard (Scancode Set 1)
 * - IRQ12: PS/2 Auxiliary Mouse (3-byte standard or 4-byte IntelliMouse)
 *
 * Reference: Intel 8042 / IBM PS/2 Technical Reference & OSDev 8042 PS/2 documentation.
 */

// Browser KeyboardEvent.code -> PS/2 Scancode Set 1 make code(s)
// Extended keys are prefixed with 0xE0.
export const CODE_TO_SET1 = {
  Escape: [0x01],
  Digit1: [0x02], Digit2: [0x03], Digit3: [0x04], Digit4: [0x05], Digit5: [0x06],
  Digit6: [0x07], Digit7: [0x08], Digit8: [0x09], Digit9: [0x0a], Digit0: [0x0b],
  Minus: [0x0c], Equal: [0x0d], Backspace: [0x0e], Tab: [0x0f],
  KeyQ: [0x10], KeyW: [0x11], KeyE: [0x12], KeyR: [0x13], KeyT: [0x14],
  KeyY: [0x15], KeyU: [0x16], KeyI: [0x17], KeyO: [0x18], KeyP: [0x19],
  BracketLeft: [0x1a], BracketRight: [0x1b], Enter: [0x1c], ControlLeft: [0x1d],
  KeyA: [0x1e], KeyS: [0x1f], KeyD: [0x20], KeyF: [0x21], KeyG: [0x22],
  KeyH: [0x23], KeyJ: [0x24], KeyK: [0x25], KeyL: [0x26], Semicolon: [0x27],
  Quote: [0x28], Backquote: [0x29], ShiftLeft: [0x2a], Backslash: [0x2b],
  KeyZ: [0x2c], KeyX: [0x2d], KeyC: [0x2e], KeyV: [0x2f], KeyB: [0x30],
  KeyN: [0x31], KeyM: [0x32], Comma: [0x33], Period: [0x34], Slash: [0x35],
  ShiftRight: [0x36], NumpadMultiply: [0x37], AltLeft: [0x38], Space: [0x39],
  CapsLock: [0x3a],
  F1: [0x3b], F2: [0x3c], F3: [0x3d], F4: [0x3e], F5: [0x3f],
  F6: [0x40], F7: [0x41], F8: [0x42], F9: [0x43], F10: [0x44],
  NumLock: [0x45], ScrollLock: [0x46],
  Numpad7: [0x47], Numpad8: [0x48], Numpad9: [0x49], NumpadSubtract: [0x4a],
  Numpad4: [0x4b], Numpad5: [0x4c], Numpad6: [0x4d], NumpadAdd: [0x4e],
  Numpad1: [0x4f], Numpad2: [0x50], Numpad3: [0x51], Numpad0: [0x52],
  NumpadDecimal: [0x53],
  F11: [0x57], F12: [0x58],
  // Extended (0xE0-prefixed) keys
  NumpadEnter: [0xe0, 0x1c],
  ControlRight: [0xe0, 0x1d],
  NumpadDivide: [0xe0, 0x35],
  AltRight: [0xe0, 0x38],
  Home: [0xe0, 0x47],
  ArrowUp: [0xe0, 0x48],
  PageUp: [0xe0, 0x49],
  ArrowLeft: [0xe0, 0x4b],
  ArrowRight: [0xe0, 0x4d],
  End: [0xe0, 0x4f],
  ArrowDown: [0xe0, 0x50],
  PageDown: [0xe0, 0x51],
  Insert: [0xe0, 0x52],
  Delete: [0xe0, 0x53],
  MetaLeft: [0xe0, 0x5b],
  MetaRight: [0xe0, 0x5c],
  ContextMenu: [0xe0, 0x5d],
};

// ASCII character -> { code, shift } helper for deterministic test typing
const ASCII_TO_KEY = {
  '\n': { code: 'Enter', shift: false },
  '\t': { code: 'Tab', shift: false },
  ' ': { code: 'Space', shift: false },
  '-': { code: 'Minus', shift: false }, '_': { code: 'Minus', shift: true },
  '=': { code: 'Equal', shift: false }, '+': { code: 'Equal', shift: true },
  '[': { code: 'BracketLeft', shift: false }, '{': { code: 'BracketLeft', shift: true },
  ']': { code: 'BracketRight', shift: false }, '}': { code: 'BracketRight', shift: true },
  '\\': { code: 'Backslash', shift: false }, '|': { code: 'Backslash', shift: true },
  ';': { code: 'Semicolon', shift: false }, ':': { code: 'Semicolon', shift: true },
  "'": { code: 'Quote', shift: false }, '"': { code: 'Quote', shift: true },
  '`': { code: 'Backquote', shift: false }, '~': { code: 'Backquote', shift: true },
  ',': { code: 'Comma', shift: false }, '<': { code: 'Comma', shift: true },
  '.': { code: 'Period', shift: false }, '>': { code: 'Period', shift: true },
  '/': { code: 'Slash', shift: false }, '?': { code: 'Slash', shift: true },
  '!': { code: 'Digit1', shift: true }, '@': { code: 'Digit2', shift: true },
  '#': { code: 'Digit3', shift: true }, '$': { code: 'Digit4', shift: true },
  '%': { code: 'Digit5', shift: true }, '^': { code: 'Digit6', shift: true },
  '&': { code: 'Digit7', shift: true }, '*': { code: 'Digit8', shift: true },
  '(': { code: 'Digit9', shift: true }, ')': { code: 'Digit0', shift: true },
};

export function asciiToKeyEvents(str) {
  const events = [];
  for (const ch of str) {
    let code = null;
    let shift = false;
    if (ch >= 'a' && ch <= 'z') {
      code = `Key${ch.toUpperCase()}`;
    } else if (ch >= 'A' && ch <= 'Z') {
      code = `Key${ch}`;
      shift = true;
    } else if (ch >= '0' && ch <= '9') {
      code = `Digit${ch}`;
    } else if (ASCII_TO_KEY[ch]) {
      code = ASCII_TO_KEY[ch].code;
      shift = ASCII_TO_KEY[ch].shift;
    } else {
      throw new Error(`Unsupported ASCII character for PS/2 typing: ${JSON.stringify(ch)}`);
    }
    if (shift) events.push({ type: 'down', code: 'ShiftLeft' });
    events.push({ type: 'down', code });
    events.push({ type: 'up', code });
    if (shift) events.push({ type: 'up', code: 'ShiftLeft' });
  }
  return events;
}

export class Ps2Controller {
  constructor({ onIrq = null, onSystemReset = null, mousePacketBytes = 3 } = {}) {
    this.onIrq = onIrq;
    this.onSystemReset = onSystemReset;
    this.defaultMousePacketBytes = mousePacketBytes;
    this.reset();
  }

  reset() {
    // Config byte: bit0=IRQ1, bit1=IRQ12, bit2=sysflag, bit6=translate Set2->Set1
    this.configByte = 0x47;
    this.outputPort = 0x03; // A20 enabled (bit 1), no reset (bit 0)
    this.pendingCmd = 0x00;
    this.kbdExpectParam = 0x00;
    this.mouseExpectParam = 0x00;

    // Mouse state
    this.mouseEnabled = true;
    this.mouseId = this.defaultMousePacketBytes === 4 ? 0x03 : 0x00;
    this.mouseSampleRate = 100;
    this.mouseResolution = 2;
    this.mouseScaling21 = false;
    this.mouseButtons = 0; // bit0=left, bit1=right, bit2=middle
    this._rateHistory = [];

    // Keyboard state
    this.kbdEnabled = true;
    this.kbdLeds = 0;
    this.pressedCodes = new Set();

    // Output queue: elements are { byte, isAux }
    this.queue = [];
    this.lastData = 0x00;
    this.lastIsAux = false;
    this.maxQueueLen = 512;
  }

  _enqueue(byte, isAux) {
    if (this.queue.length >= this.maxQueueLen) return;
    const wasEmpty = this.queue.length === 0;
    this.queue.push({ byte: byte & 0xff, isAux: Boolean(isAux) });
    if (wasEmpty) {
      this._signalFrontIrq();
    }
  }

  _signalFrontIrq() {
    if (this.queue.length === 0 || !this.onIrq) return;
    const head = this.queue[0];
    if (head.isAux) {
      if (this.configByte & 0x02) this.onIrq(12, true);
    } else {
      if (this.configByte & 0x01) this.onIrq(1, true);
    }
  }

  _clearIrqs() {
    if (!this.onIrq) return;
    this.onIrq(1, false);
    this.onIrq(12, false);
  }

  hasPendingData() {
    return this.queue.length > 0;
  }

  keyDown(code) {
    const seq = CODE_TO_SET1[code];
    if (!seq) return false;
    this.pressedCodes.add(code);
    for (const b of seq) {
      this._enqueue(b, false);
    }
    return true;
  }

  keyUp(code) {
    const seq = CODE_TO_SET1[code];
    if (!seq) return false;
    this.pressedCodes.delete(code);
    if (seq.length === 2 && seq[0] === 0xe0) {
      this._enqueue(0xe0, false);
      this._enqueue((seq[1] | 0x80) & 0xff, false);
    } else {
      this._enqueue((seq[0] | 0x80) & 0xff, false);
    }
    return true;
  }

  releaseAllKeys() {
    for (const code of Array.from(this.pressedCodes)) {
      this.keyUp(code);
    }
    if (this.mouseButtons !== 0) {
      this.mouseButtons = 0;
      this.mouseMove(0, 0, 0);
    }
  }

  /**
   * Inject PS/2 mouse motion (browser coords: dx right+, dy down+, wheel).
   */
  mouseMove(dx, dy, wheel = 0) {
    if (!this.mouseEnabled) return;
    // PS/2 Y axis is up-positive
    let remX = Math.trunc(dx);
    let remY = Math.trunc(-dy);
    let remZ = Math.trunc(wheel);
    let sentAny = false;

    while (remX !== 0 || remY !== 0 || remZ !== 0 || !sentAny) {
      const stepX = Math.max(-127, Math.min(127, remX));
      const stepY = Math.max(-127, Math.min(127, remY));
      const stepZ = Math.max(-7, Math.min(7, remZ));
      remX -= stepX;
      remY -= stepY;
      remZ -= stepZ;

      let b0 = 0x08 | (this.mouseButtons & 0x07);
      if (stepX < 0) b0 |= 0x10;
      if (stepY < 0) b0 |= 0x20;
      this._enqueue(b0, true);
      this._enqueue(stepX & 0xff, true);
      this._enqueue(stepY & 0xff, true);
      if (this.mouseId === 0x03 || this.mouseId === 0x04) {
        this._enqueue(stepZ & 0xff, true);
      }
      sentAny = true;
    }
  }

  mouseButton(button, pressed) {
    // button: 0=left, 1=middle, 2=right (DOM standard MouseEvent.button)
    let bit = 0;
    if (button === 0) bit = 1;
    else if (button === 2) bit = 2;
    else if (button === 1) bit = 4;
    if (!bit) return;
    if (pressed) this.mouseButtons |= bit;
    else this.mouseButtons &= ~bit;
    this.mouseMove(0, 0, 0);
  }

  ioRead8(port) {
    if (port === 0x64) {
      let status = 0x14; // keyboard unlocked (0x10) + system flag (0x04)
      if (this.queue.length > 0) {
        status |= 0x01; // OBF
        if (this.queue[0].isAux) status |= 0x20; // AUXB
      }
      return status;
    }
    if (port === 0x60) {
      if (this.queue.length > 0) {
        const item = this.queue.shift();
        this.lastData = item.byte;
        this.lastIsAux = item.isAux;
        this._clearIrqs();
        if (this.queue.length > 0) {
          this._signalFrontIrq();
        }
      }
      return this.lastData;
    }
    return 0xff;
  }

  ioWrite8(port, val) {
    const v = val & 0xff;
    if (port === 0x64) {
      switch (v) {
        case 0x20: // Read command byte
          this._enqueue(this.configByte, false);
          break;
        case 0x60: // Write command byte
        case 0xd1: // Write controller output port
        case 0xd2: // Write keyboard output buffer
        case 0xd3: // Write mouse output buffer
        case 0xd4: // Write byte to PS/2 mouse
          this.pendingCmd = v;
          break;
        case 0xa7: // Disable mouse
          this.configByte |= 0x20;
          break;
        case 0xa8: // Enable mouse
          this.configByte &= ~0x20;
          break;
        case 0xa9: // Mouse interface test
          this._enqueue(0x00, false);
          break;
        case 0xaa: // Controller self-test
          this._enqueue(0x55, false);
          break;
        case 0xab: // Keyboard interface test
          this._enqueue(0x00, false);
          break;
        case 0xad: // Disable keyboard
          this.configByte |= 0x10;
          break;
        case 0xae: // Enable keyboard
          this.configByte &= ~0x10;
          break;
        case 0xd0: // Read controller output port
          this._enqueue(this.outputPort, false);
          break;
        case 0xfe: // Pulse CPU reset
          if (this.onSystemReset) this.onSystemReset();
          break;
        default:
          break;
      }
      return;
    }

    if (port === 0x60) {
      if (this.pendingCmd !== 0) {
        const cmd = this.pendingCmd;
        this.pendingCmd = 0;
        if (cmd === 0x60) {
          this.configByte = v;
          this._signalFrontIrq();
        } else if (cmd === 0xd1) {
          this.outputPort = v | 0x02; // keep A20 enabled
        } else if (cmd === 0xd2) {
          this._enqueue(v, false);
        } else if (cmd === 0xd3) {
          this._enqueue(v, true);
        } else if (cmd === 0xd4) {
          this._handleMouseByte(v);
        }
        return;
      }
      this._handleKeyboardByte(v);
    }
  }

  _handleKeyboardByte(v) {
    if (this.kbdExpectParam !== 0) {
      const cmd = this.kbdExpectParam;
      this.kbdExpectParam = 0;
      if (cmd === 0xed) this.kbdLeds = v;
      this._enqueue(0xfa, false); // ACK
      return;
    }
    switch (v) {
      case 0xed: // Set LEDs
      case 0xf0: // Get/set scancode set
      case 0xf3: // Set typematic rate
        this.kbdExpectParam = v;
        this._enqueue(0xfa, false);
        break;
      case 0xee: // Echo
        this._enqueue(0xee, false);
        break;
      case 0xf2: // Identify keyboard
        this._enqueue(0xfa, false);
        this._enqueue(0xab, false);
        this._enqueue(0x83, false);
        break;
      case 0xf4: // Enable scanning
        this.kbdEnabled = true;
        this._enqueue(0xfa, false);
        break;
      case 0xf5: // Disable scanning
        this.kbdEnabled = false;
        this._enqueue(0xfa, false);
        break;
      case 0xf6: // Set defaults
        this.kbdEnabled = true;
        this._enqueue(0xfa, false);
        break;
      case 0xff: // Reset
        this.kbdEnabled = true;
        this._enqueue(0xfa, false);
        this._enqueue(0xaa, false);
        break;
      default:
        this._enqueue(0xfa, false);
        break;
    }
  }

  _handleMouseByte(v) {
    if (this.mouseExpectParam !== 0) {
      const cmd = this.mouseExpectParam;
      this.mouseExpectParam = 0;
      if (cmd === 0xf3) {
        this.mouseSampleRate = v;
        this._rateHistory.push(v);
        if (this._rateHistory.length > 3) this._rateHistory.shift();
        if (
          this._rateHistory.length === 3 &&
          this._rateHistory[0] === 200 &&
          this._rateHistory[1] === 100 &&
          this._rateHistory[2] === 80
        ) {
          this.mouseId = 0x03; // IntelliMouse wheel enabled
        }
      } else if (cmd === 0xe8) {
        this.mouseResolution = v & 0x03;
      }
      this._enqueue(0xfa, true);
      return;
    }
    switch (v) {
      case 0xe6: // Scaling 1:1
        this.mouseScaling21 = false;
        this._enqueue(0xfa, true);
        break;
      case 0xe7: // Scaling 2:1
        this.mouseScaling21 = true;
        this._enqueue(0xfa, true);
        break;
      case 0xe8: // Set resolution
      case 0xf3: // Set sample rate
        this.mouseExpectParam = v;
        this._enqueue(0xfa, true);
        break;
      case 0xe9: { // Status request
        let st = this.mouseButtons & 0x07;
        if (this.mouseScaling21) st |= 0x10;
        if (this.mouseEnabled) st |= 0x20;
        this._enqueue(0xfa, true);
        this._enqueue(st, true);
        this._enqueue(this.mouseResolution, true);
        this._enqueue(this.mouseSampleRate, true);
        break;
      }
      case 0xf2: // Get device ID
        this._enqueue(0xfa, true);
        this._enqueue(this.mouseId, true);
        break;
      case 0xf4: // Enable reporting
        this.mouseEnabled = true;
        this._enqueue(0xfa, true);
        break;
      case 0xf5: // Disable reporting
        this.mouseEnabled = false;
        this._enqueue(0xfa, true);
        break;
      case 0xf6: // Set defaults
        this.mouseSampleRate = 100;
        this.mouseResolution = 2;
        this.mouseScaling21 = false;
        this.mouseEnabled = false;
        this._enqueue(0xfa, true);
        break;
      case 0xff: // Reset
        this.mouseId = 0x00;
        this.mouseSampleRate = 100;
        this.mouseResolution = 2;
        this.mouseEnabled = false;
        this._rateHistory = [];
        this._enqueue(0xfa, true);
        this._enqueue(0xaa, true);
        this._enqueue(0x00, true);
        break;
      default:
        this._enqueue(0xfa, true);
        break;
    }
  }

  saveState() {
    return {
      configByte: this.configByte,
      mouseId: this.mouseId,
      mouseEnabled: this.mouseEnabled,
      mouseSampleRate: this.mouseSampleRate,
      mouseResolution: this.mouseResolution,
    };
  }

  loadState(state) {
    this.reset();
    if (!state) return;
    this.configByte = state.configByte ?? 0x47;
    this.mouseId = state.mouseId ?? this.mouseId;
    this.mouseEnabled = state.mouseEnabled ?? true;
    this.mouseSampleRate = state.mouseSampleRate ?? 100;
    this.mouseResolution = state.mouseResolution ?? 2;
  }
}
