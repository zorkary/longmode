import net from 'node:net';
import fs from 'node:fs';
import { parsePpm, encodeRgbaToPng } from './png.mjs';

export class QmpClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.socket = null;
    this.buffer = '';
    this.waiters = [];
    this.events = [];
  }

  async connect(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this._connectOnce();
        // Wait for QMP greeting
        const greeting = await this._nextMessage();
        if (!greeting.QMP) {
          throw new Error(`Unexpected QMP greeting: ${JSON.stringify(greeting)}`);
        }
        await this.execute('qmp_capabilities');
        return greeting;
      } catch (err) {
        if (this.socket) {
          this.socket.destroy();
          this.socket = null;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error(`Timed out connecting to QMP socket ${this.socketPath}`);
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      sock.once('connect', () => {
        this.socket = sock;
        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('error', () => {});
        resolve();
      });
      sock.once('error', reject);
    });
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let nl;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.event) {
        this.events.push(msg);
      } else if (this.waiters.length > 0) {
        this.waiters.shift()(msg);
      } else {
        this._queued = this._queued || [];
        this._queued.push(msg);
      }
    }
  }

  _nextMessage() {
    if (this._queued && this._queued.length > 0) {
      return Promise.resolve(this._queued.shift());
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async execute(command, args) {
    const payload = args ? { execute: command, arguments: args } : { execute: command };
    this.socket.write(JSON.stringify(payload) + '\n');
    const resp = await this._nextMessage();
    if (resp.error) {
      throw new Error(`QMP ${command} failed: ${JSON.stringify(resp.error)}`);
    }
    return resp.return;
  }

  async hmp(commandLine) {
    return this.execute('human-monitor-command', { 'command-line': commandLine });
  }

  async sendKey(qcodes, holdTimeMs = 60) {
    const keys = (Array.isArray(qcodes) ? qcodes : [qcodes]).map((k) => ({
      type: 'qcode',
      data: k,
    }));
    await this.execute('send-key', { keys, 'hold-time': holdTimeMs });
  }

  async typeString(str, delayMs = 80) {
    const SHIFT_MAP = {
      '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6',
      '&': '7', '*': '8', '(': '9', ')': '0', '_': 'minus', '+': 'equal',
      '{': 'bracket_left', '}': 'bracket_right', '|': 'backslash',
      ':': 'semicolon', '"': 'apostrophe', '<': 'comma', '>': 'dot', '?': 'slash',
      '~': 'grave_accent',
    };
    const PLAIN_MAP = {
      ' ': 'spc', '\n': 'ret', '\t': 'tab',
      '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right',
      '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe', ',': 'comma',
      '.': 'dot', '/': 'slash', '`': 'grave_accent',
    };
    for (const ch of str) {
      if (ch >= 'a' && ch <= 'z') {
        await this.sendKey([ch]);
      } else if (ch >= 'A' && ch <= 'Z') {
        await this.sendKey(['shift', ch.toLowerCase()]);
      } else if (ch >= '0' && ch <= '9') {
        await this.sendKey([ch]);
      } else if (SHIFT_MAP[ch]) {
        await this.sendKey(['shift', SHIFT_MAP[ch]]);
      } else if (PLAIN_MAP[ch]) {
        await this.sendKey([PLAIN_MAP[ch]]);
      } else {
        throw new Error(`Unmapped character for QMP typing: ${JSON.stringify(ch)}`);
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  async screendumpPng(ppmPath, pngPath) {
    await this.execute('screendump', { filename: ppmPath });
    const ppm = fs.readFileSync(ppmPath);
    const { width, height, rgba } = parsePpm(ppm);
    const png = encodeRgbaToPng(rgba, width, height);
    fs.writeFileSync(pngPath, png);
    return { width, height, rgba };
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
