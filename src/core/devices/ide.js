/**
 * Legacy ATA PIO IDE Controller with immutable base disk + in-memory CoW overlay.
 *
 * Channels:
 * - Primary:   0x1F0..0x1F7 (cmd block), 0x3F6 (alt status / dev control), IRQ14
 * - Secondary: 0x170..0x177 (cmd block), 0x376 (alt status / dev control), IRQ15
 *
 * Security / isolation:
 * - Base disk image is strictly immutable in memory.
 * - All guest sector writes land in an in-memory Map<lba, Uint8Array(512)>.
 * - resetOverlay() discards all guest modifications instantly.
 * - Zero host filesystem access.
 *
 * Reference: ATA/ATAPI-4 Specification & OSDev ATA PIO Mode documentation.
 */

const SECTOR_SIZE = 512;

// ATA Status bits
const SR_ERR  = 0x01;
const SR_DRQ  = 0x08;
const SR_DSC  = 0x10;
const SR_DRDY = 0x40;
const SR_BSY  = 0x80;

function writeIdentifyAscii(buf16, startWord, wordCount, str) {
  const padded = str.padEnd(wordCount * 2, ' ');
  for (let i = 0; i < wordCount; i++) {
    const hi = padded.charCodeAt(i * 2) & 0xff;
    const lo = padded.charCodeAt(i * 2 + 1) & 0xff;
    buf16[startWord + i] = (hi << 8) | lo;
  }
}

export class CowDisk {
  constructor(baseBytes) {
    if (!(baseBytes instanceof Uint8Array)) {
      throw new TypeError('CowDisk requires a Uint8Array base image');
    }
    if (baseBytes.length % SECTOR_SIZE !== 0) {
      throw new Error(`Disk image size ${baseBytes.length} is not a multiple of ${SECTOR_SIZE}`);
    }
    this.base = baseBytes;
    this.sectorCount = baseBytes.length / SECTOR_SIZE;
    this.overlay = new Map();
    this.readCount = 0;
    this.writeCount = 0;
  }

  readSector(lba, outBuf) {
    if (lba < 0 || lba >= this.sectorCount) return false;
    this.readCount++;
    const dirty = this.overlay.get(lba);
    if (dirty) {
      outBuf.set(dirty);
    } else {
      const off = lba * SECTOR_SIZE;
      outBuf.set(this.base.subarray(off, off + SECTOR_SIZE));
    }
    return true;
  }

  writeSector(lba, inBuf) {
    if (lba < 0 || lba >= this.sectorCount) return false;
    this.writeCount++;
    let slot = this.overlay.get(lba);
    if (!slot) {
      slot = new Uint8Array(SECTOR_SIZE);
      this.overlay.set(lba, slot);
    }
    slot.set(inBuf.subarray(0, SECTOR_SIZE));
    return true;
  }

  get dirtySectorCount() {
    return this.overlay.size;
  }

  resetOverlay() {
    this.overlay.clear();
  }
}

class IdeChannel {
  constructor({ irq, disk = null, onIrq = null }) {
    this.irq = irq;
    this.disk = disk; // unit 0 (master); unit 1 (slave) is absent
    this.onIrq = onIrq;
    this.reset();
  }

  reset() {
    this.error = 0x01; // diagnostic passed
    this.features = 0;
    this.featuresPrev = 0;
    this.sectorCount = 1;
    this.sectorCountPrev = 0;
    this.lbaLo = 1;
    this.lbaLoPrev = 0;
    this.lbaMid = 0;
    this.lbaMidPrev = 0;
    this.lbaHi = 0;
    this.lbaHiPrev = 0;
    this.driveHead = 0xa0; // master selected
    this.devControl = 0x00;
    this.status = this.disk ? (SR_DRDY | SR_DSC) : 0x00;
    this.multipleSectors = 1;

    // PIO transfer state
    this.xferMode = 'idle'; // 'idle' | 'read' | 'read-pending' | 'write' | 'identify'
    this.xferLba = 0;
    this.pendingLba = 0;
    this.pendingChunkIndex = -1;
    this.xferSectorsLeft = 0;
    this.xferBuf = new Uint8Array(SECTOR_SIZE);
    this.xferPos = 0;
    this.irqPending = false;
  }

  get selectedUnit() {
    return (this.driveHead >>> 4) & 1;
  }

  get hasSelectedDrive() {
    return this.selectedUnit === 0 && this.disk !== null;
  }

  _raiseIrq() {
    if (!(this.devControl & 0x02)) { // nIEN == 0
      this.irqPending = true;
      if (this.onIrq) this.onIrq(this.irq, true);
    }
  }

  _clearIrq() {
    if (this.irqPending) {
      this.irqPending = false;
      if (this.onIrq) this.onIrq(this.irq, false);
    }
  }

  _getLba28() {
    return (
      (this.lbaLo & 0xff) |
      ((this.lbaMid & 0xff) << 8) |
      ((this.lbaHi & 0xff) << 16) |
      ((this.driveHead & 0x0f) << 24)
    ) >>> 0;
  }

  _getLba48() {
    const lo = (
      (this.lbaLo & 0xff) |
      ((this.lbaMid & 0xff) << 8) |
      ((this.lbaHi & 0xff) << 16) |
      ((this.lbaLoPrev & 0xff) << 24)
    ) >>> 0;
    const hi = ((this.lbaMidPrev & 0xff) | ((this.lbaHiPrev & 0xff) << 8)) >>> 0;
    return hi * 0x100000000 + lo;
  }

  _buildIdentifyBlock() {
    const w = new Uint16Array(256);
    const totalSectors = this.disk.sectorCount;
    const cyls = Math.min(16383, Math.max(1, Math.floor(totalSectors / (16 * 63))));
    w[0] = 0x0040; // fixed non-removable disk
    w[1] = cyls;
    w[3] = 16; // heads
    w[6] = 63; // sectors/track
    writeIdentifyAscii(w, 10, 10, 'X86EMU-0001');
    writeIdentifyAscii(w, 23, 4, '1.0');
    writeIdentifyAscii(w, 27, 20, 'PUREJS-X86 ATA HARDDISK');
    w[47] = 0x8010; // max 16 sectors per DRQ on READ/WRITE MULTIPLE
    w[49] = 0x0200; // LBA supported
    w[51] = 0x0200; // PIO timing
    w[53] = 0x0007; // words 54-58, 64-70, 88 valid
    w[54] = cyls;
    w[55] = 16;
    w[56] = 63;
    const chsCap = Math.min(totalSectors, cyls * 16 * 63);
    w[57] = chsCap & 0xffff;
    w[58] = (chsCap >>> 16) & 0xffff;
    w[59] = 0x0100 | (this.multipleSectors & 0xff);
    const lba28 = Math.min(totalSectors, 0x0fffffff);
    w[60] = lba28 & 0xffff;
    w[61] = (lba28 >>> 16) & 0xffff;
    w[64] = 0x0003; // PIO modes 3 & 4
    w[80] = 0x007e; // ATA-1..ATA-6
    w[82] = 0x4200; // NOP/device reset/write cache
    w[83] = 0x7400; // LBA48 supported (bit 10) + flush cache ext (bit 13) + valid (bit 14)
    w[84] = 0x4000;
    w[85] = 0x4200;
    w[86] = 0x3400; // LBA48 enabled
    w[87] = 0x4000;
    w[100] = totalSectors & 0xffff;
    w[101] = (totalSectors >>> 16) & 0xffff;
    w[102] = Math.floor(totalSectors / 0x100000000) & 0xffff;
    w[103] = 0;

    const bytes = new Uint8Array(w.buffer, w.byteOffset, SECTOR_SIZE);
    this.xferBuf.set(bytes);
  }

  _startRead(lba, count) {
    const r = this.disk.readSector(lba, this.xferBuf);
    if (r === false) {
      this.error = 0x10; // IDNF
      this.status = SR_DRDY | SR_ERR;
      this.xferMode = 'idle';
      this.pendingChunkIndex = -1;
      this._raiseIrq();
      return;
    }
    this.xferLba = lba;
    this.xferSectorsLeft = count;
    this.xferPos = 0;
    this.error = 0;
    if (r === 'pending') {
      this.xferMode = 'read-pending';
      this.pendingLba = lba;
      this.pendingChunkIndex = this.disk.chunkIndexForLba(lba);
      this.status = SR_BSY; // Drive busy fetching chunk from demand-loaded backing store
      return;
    }
    this.xferMode = 'read';
    this.pendingChunkIndex = -1;
    this.status = SR_DRDY | SR_DSC | SR_DRQ;
    this._raiseIrq();
  }

  completePendingRead() {
    if (this.xferMode !== 'read-pending' || !this.disk) return false;
    const r = this.disk.readSector(this.pendingLba, this.xferBuf);
    if (r === 'pending') {
      this.pendingChunkIndex = this.disk.chunkIndexForLba(this.pendingLba);
      return 'pending';
    }
    if (r === false) {
      this.error = 0x10; // IDNF
      this.status = SR_DRDY | SR_ERR;
      this.xferMode = 'idle';
      this.pendingChunkIndex = -1;
      this._raiseIrq();
      return false;
    }
    this.xferMode = 'read';
    this.pendingChunkIndex = -1;
    this.error = 0;
    this.status = SR_DRDY | SR_DSC | SR_DRQ;
    this._raiseIrq();
    return true;
  }

  failPendingRead(errorBits = 0x40) {
    if (this.xferMode !== 'read-pending') return false;
    this.error = errorBits & 0xff; // 0x40 = UNC (uncorrectable data error)
    this.status = SR_DRDY | SR_ERR;
    this.xferMode = 'idle';
    this.pendingChunkIndex = -1;
    this._raiseIrq();
    return true;
  }

  _startWrite(lba, count) {
    if (lba < 0 || lba + count > this.disk.sectorCount) {
      this.error = 0x10; // IDNF
      this.status = SR_DRDY | SR_ERR;
      this.xferMode = 'idle';
      this._raiseIrq();
      return;
    }
    this.xferMode = 'write';
    this.xferLba = lba;
    this.xferSectorsLeft = count;
    this.xferPos = 0;
    this.error = 0;
    this.status = SR_DRDY | SR_DSC | SR_DRQ;
  }

  _executeCommand(cmd) {
    this._clearIrq();
    this.pendingChunkIndex = -1;
    if (!this.hasSelectedDrive) {
      this.status = 0x00;
      this.error = 0x04; // ABRT
      return;
    }

    switch (cmd) {
      case 0xec: // IDENTIFY DEVICE
        this._buildIdentifyBlock();
        this.xferMode = 'identify';
        this.xferSectorsLeft = 1;
        this.xferPos = 0;
        this.error = 0;
        this.status = SR_DRDY | SR_DSC | SR_DRQ;
        this._raiseIrq();
        break;

      case 0xa1: // IDENTIFY PACKET DEVICE (not ATAPI -> abort cleanly)
        this.error = 0x04; // ABRT
        this.status = SR_DRDY | SR_ERR;
        this._raiseIrq();
        break;

      case 0x20: // READ SECTORS (LBA28)
      case 0x21:
      case 0xc4: { // READ MULTIPLE (LBA28)
        const count = this.sectorCount === 0 ? 256 : this.sectorCount;
        this._startRead(this._getLba28(), count);
        break;
      }

      case 0x24: // READ SECTORS EXT (LBA48)
      case 0x29: { // READ MULTIPLE EXT (LBA48)
        const raw = ((this.sectorCountPrev & 0xff) << 8) | (this.sectorCount & 0xff);
        const count = raw === 0 ? 65536 : raw;
        this._startRead(this._getLba48(), count);
        break;
      }

      case 0x30: // WRITE SECTORS (LBA28)
      case 0x31:
      case 0xc5: { // WRITE MULTIPLE (LBA28)
        const count = this.sectorCount === 0 ? 256 : this.sectorCount;
        this._startWrite(this._getLba28(), count);
        break;
      }

      case 0x34: // WRITE SECTORS EXT (LBA48)
      case 0x39: { // WRITE MULTIPLE EXT (LBA48)
        const raw = ((this.sectorCountPrev & 0xff) << 8) | (this.sectorCount & 0xff);
        const count = raw === 0 ? 65536 : raw;
        this._startWrite(this._getLba48(), count);
        break;
      }

      case 0xc6: // SET MULTIPLE MODE
        this.multipleSectors = this.sectorCount || 1;
        this.error = 0;
        this.status = SR_DRDY | SR_DSC;
        this._raiseIrq();
        break;

      case 0xe7: // FLUSH CACHE
      case 0xea: // FLUSH CACHE EXT
      case 0x91: // INITIALIZE DEVICE PARAMETERS
      case 0xef: // SET FEATURES
      case 0x00: // NOP
        this.error = 0;
        this.status = SR_DRDY | SR_DSC;
        this._raiseIrq();
        break;

      case 0x08: // DEVICE RESET
        this.error = 0x01;
        this.sectorCount = 1;
        this.lbaLo = 1;
        this.lbaMid = 0;
        this.lbaHi = 0;
        this.status = SR_DRDY | SR_DSC;
        this.xferMode = 'idle';
        break;

      default:
        // Unknown ATA command: abort cleanly per ATA spec
        this.error = 0x04;
        this.status = SR_DRDY | SR_ERR;
        this._raiseIrq();
        break;
    }
  }

  _readDataByte() {
    if (this.xferMode !== 'read' && this.xferMode !== 'identify') return 0;
    const b = this.xferBuf[this.xferPos++];
    if (this.xferPos >= SECTOR_SIZE) {
      this.xferPos = 0;
      this.xferSectorsLeft--;
      if (this.xferSectorsLeft > 0 && this.xferMode === 'read') {
        this.xferLba++;
        const r = this.disk.readSector(this.xferLba, this.xferBuf);
        if (r === 'pending') {
          this.xferMode = 'read-pending';
          this.pendingLba = this.xferLba;
          this.pendingChunkIndex = this.disk.chunkIndexForLba(this.xferLba);
          this.status = SR_BSY;
        } else if (r === false) {
          this.error = 0x10;
          this.status = SR_DRDY | SR_ERR;
          this.xferMode = 'idle';
          this.pendingChunkIndex = -1;
          this._raiseIrq();
        } else {
          this.status = SR_DRDY | SR_DSC | SR_DRQ;
          this._raiseIrq();
        }
      } else {
        this.xferMode = 'idle';
        this.pendingChunkIndex = -1;
        this.status = SR_DRDY | SR_DSC;
      }
    }
    return b;
  }

  _writeDataByte(b) {
    if (this.xferMode !== 'write') return;
    this.xferBuf[this.xferPos++] = b & 0xff;
    if (this.xferPos >= SECTOR_SIZE) {
      this.disk.writeSector(this.xferLba, this.xferBuf);
      this.xferPos = 0;
      this.xferLba++;
      this.xferSectorsLeft--;
      if (this.xferSectorsLeft > 0) {
        this.status = SR_DRDY | SR_DSC | SR_DRQ;
      } else {
        this.xferMode = 'idle';
        this.status = SR_DRDY | SR_DSC;
      }
      this._raiseIrq();
    }
  }

  readData(width) {
    if (width === 1) return this._readDataByte();
    if (width === 2) {
      const b0 = this._readDataByte();
      const b1 = this._readDataByte();
      return b0 | (b1 << 8);
    }
    const b0 = this._readDataByte();
    const b1 = this._readDataByte();
    const b2 = this._readDataByte();
    const b3 = this._readDataByte();
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  writeData(width, val) {
    this._writeDataByte(val & 0xff);
    if (width >= 2) this._writeDataByte((val >>> 8) & 0xff);
    if (width >= 4) {
      this._writeDataByte((val >>> 16) & 0xff);
      this._writeDataByte((val >>> 24) & 0xff);
    }
  }

  readReg(reg) {
    if (!this.hasSelectedDrive) return 0x00;
    const hob = (this.devControl & 0x80) !== 0;
    switch (reg) {
      case 1: return this.error;
      case 2: return hob ? this.sectorCountPrev : this.sectorCount;
      case 3: return hob ? this.lbaLoPrev : this.lbaLo;
      case 4: return hob ? this.lbaMidPrev : this.lbaMid;
      case 5: return hob ? this.lbaHiPrev : this.lbaHi;
      case 6: return this.driveHead;
      case 7: // Regular Status clears pending IRQ
        this._clearIrq();
        return this.status;
      default:
        return 0xff;
    }
  }

  writeReg(reg, val) {
    const v = val & 0xff;
    switch (reg) {
      case 1:
        this.featuresPrev = this.features;
        this.features = v;
        break;
      case 2:
        this.sectorCountPrev = this.sectorCount;
        this.sectorCount = v;
        break;
      case 3:
        this.lbaLoPrev = this.lbaLo;
        this.lbaLo = v;
        break;
      case 4:
        this.lbaMidPrev = this.lbaMid;
        this.lbaMid = v;
        break;
      case 5:
        this.lbaHiPrev = this.lbaHi;
        this.lbaHi = v;
        break;
      case 6:
        this.driveHead = v | 0xa0;
        break;
      case 7:
        this._executeCommand(v);
        break;
      default:
        break;
    }
  }

  readAltStatus() {
    if (!this.hasSelectedDrive) return 0x00;
    return this.status;
  }

  writeDevControl(val) {
    const prevSrst = (this.devControl & 0x04) !== 0;
    const newSrst = (val & 0x04) !== 0;
    this.devControl = val & 0xff;
    if (prevSrst && !newSrst) {
      // Falling edge of SRST resets channel signature
      this.error = 0x01;
      this.sectorCount = 1;
      this.lbaLo = 1;
      this.lbaMid = 0;
      this.lbaHi = 0;
      this.xferMode = 'idle';
      this.pendingChunkIndex = -1;
      this.status = this.hasSelectedDrive ? (SR_DRDY | SR_DSC) : 0x00;
    }
  }
}

export class IdeController {
  constructor({ primaryDisk = null, onIrq = null } = {}) {
    this.primaryDisk = primaryDisk;
    this.primary = new IdeChannel({ irq: 14, disk: primaryDisk, onIrq });
    this.secondary = new IdeChannel({ irq: 15, disk: null, onIrq });
  }

  reset() {
    this.primary.reset();
    this.secondary.reset();
  }

  resetOverlay() {
    if (this.primaryDisk) this.primaryDisk.resetOverlay();
  }

  hasPendingRead() {
    return this.primary.pendingChunkIndex >= 0;
  }

  getPendingChunkIndex() {
    return this.primary.pendingChunkIndex;
  }

  completePendingRead() {
    return this.primary.completePendingRead();
  }

  failPendingRead(errorBits = 0x40) {
    return this.primary.failPendingRead(errorBits);
  }

  handlesPort(port) {
    return (
      (port >= 0x1f0 && port <= 0x1f7) ||
      port === 0x3f6 ||
      port === 0x3f7 ||
      (port >= 0x170 && port <= 0x177) ||
      port === 0x376 ||
      port === 0x377
    );
  }

  ioRead(port, width) {
    if (port === 0x1f0) return this.primary.readData(width);
    if (port >= 0x1f1 && port <= 0x1f7) return this.primary.readReg(port - 0x1f0);
    if (port === 0x3f6) return this.primary.readAltStatus();
    if (port === 0x3f7) return 0x7f; // Drive Address reg

    if (port === 0x170) return this.secondary.readData(width);
    if (port >= 0x171 && port <= 0x177) return this.secondary.readReg(port - 0x170);
    if (port === 0x376) return this.secondary.readAltStatus();
    if (port === 0x377) return 0x7f;
    return 0xff;
  }

  ioWrite(port, width, val) {
    if (port === 0x1f0) { this.primary.writeData(width, val); return; }
    if (port >= 0x1f1 && port <= 0x1f7) { this.primary.writeReg(port - 0x1f0, val); return; }
    if (port === 0x3f6) { this.primary.writeDevControl(val); return; }

    if (port === 0x170) { this.secondary.writeData(width, val); return; }
    if (port >= 0x171 && port <= 0x177) { this.secondary.writeReg(port - 0x170, val); return; }
    if (port === 0x376) { this.secondary.writeDevControl(val); return; }
  }
}
