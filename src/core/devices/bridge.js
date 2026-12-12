/**
 * Two-way 0xE9 custom virtual hardware bridge.
 *
 * Guest -> Host: OutU8(0xE9, byte) appends UTF-8 bytes into a bounded line
 * buffer and emits complete newline-delimited messages via onMessage(line).
 *
 * Host -> Guest: pushBridgeData(text) enqueues UTF-8 bytes into a bounded FIFO.
 * InU8(0xE9) pops and returns the next byte, or 0x00 when the queue is empty.
 *
 * Security boundary: strictly bounded text/bytes only. All guest output is
 * treated as untrusted data. No host JS evaluation, DOM, storage, network, or
 * filesystem access is exposed.
 */

export const BRIDGE_PORT = 0xe9;
export const BRIDGE_MAX_LINE_BYTES = 4096;
export const BRIDGE_MAX_RX_QUEUE_BYTES = 8192;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export class HostBridge {
  constructor({
    maxLineBytes = BRIDGE_MAX_LINE_BYTES,
    maxRxBytes = BRIDGE_MAX_RX_QUEUE_BYTES,
    onMessage = null,
  } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.maxRxBytes = maxRxBytes;
    this.onMessage = onMessage;

    // Guest -> Host line buffer
    this._txBuf = new Uint8Array(maxLineBytes);
    this._txLen = 0;
    this._txOverflowing = false;

    // Host -> Guest circular byte queue
    this._rxBuf = new Uint8Array(maxRxBytes);
    this._rxHead = 0;
    this._rxTail = 0;
    this._rxCount = 0;

    // Diagnostics / stats
    this.messagesReceived = 0;
    this.txOverflowCount = 0;
    this.rxDroppedBytes = 0;
    this.bytesFromGuest = 0;
    this.bytesToGuest = 0;
  }

  reset() {
    this._txLen = 0;
    this._txOverflowing = false;
    this._rxHead = 0;
    this._rxTail = 0;
    this._rxCount = 0;
    this.messagesReceived = 0;
    this.txOverflowCount = 0;
    this.rxDroppedBytes = 0;
    this.bytesFromGuest = 0;
    this.bytesToGuest = 0;
  }

  /**
   * Enqueue UTF-8 text (or Uint8Array bytes) from host to guest.
   * Returns { accepted, dropped, queued }.
   */
  pushBridgeData(data) {
    const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('pushBridgeData expects a string or Uint8Array');
    }
    let accepted = 0;
    let dropped = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (this._rxCount < this.maxRxBytes) {
        this._rxBuf[this._rxTail] = bytes[i];
        this._rxTail = (this._rxTail + 1) % this.maxRxBytes;
        this._rxCount++;
        accepted++;
      } else {
        dropped++;
        this.rxDroppedBytes++;
      }
    }
    return { accepted, dropped, queued: this._rxCount };
  }

  get rxPending() {
    return this._rxCount;
  }

  /**
   * Guest InU8(0xE9): returns next byte in queue, or 0x00 if empty.
   */
  read8() {
    if (this._rxCount === 0) return 0x00;
    const b = this._rxBuf[this._rxHead];
    this._rxHead = (this._rxHead + 1) % this.maxRxBytes;
    this._rxCount--;
    this.bytesToGuest++;
    return b;
  }

  /**
   * Guest OutU8(0xE9, val): accumulate bytes into bounded newline-delimited messages.
   */
  write8(val) {
    const b = val & 0xff;
    this.bytesFromGuest++;

    if (b === 0x0a) { // '\n'
      if (!this._txOverflowing) {
        let len = this._txLen;
        if (len > 0 && this._txBuf[len - 1] === 0x0d) len--; // strip trailing '\r'
        const msg = textDecoder.decode(this._txBuf.subarray(0, len));
        this.messagesReceived++;
        this._txLen = 0;
        if (this.onMessage) {
          this.onMessage(msg);
        }
      } else {
        // Overflowed line terminated cleanly; reset for next line
        this._txLen = 0;
        this._txOverflowing = false;
      }
      return;
    }

    if (this._txOverflowing) return;

    if (this._txLen < this.maxLineBytes) {
      this._txBuf[this._txLen++] = b;
    } else {
      this._txOverflowing = true;
      this.txOverflowCount++;
    }
  }
}
