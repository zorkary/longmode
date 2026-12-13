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
    this._queued = [];
    this.closed = false;
  }

  async connect(timeoutMs = 15000) {
    const timeout = new Error('Timed out connecting to QMP socket');
    const timer = setTimeout(() => this.close(timeout), timeoutMs);
    try {
      while (!this.closed) {
        try {
          await this._connectOnce();
          break;
        } catch (err) {
          if (this.closed || !['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      const greeting = await this._nextMessage();
      if (!greeting.QMP) throw new Error('Unexpected QMP greeting');
      await this.execute('qmp_capabilities');
      return greeting;
    } catch (err) {
      this.close(err);
      throw this.closed;
    } finally {
      clearTimeout(timer);
    }
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      this.socket = sock;
      this.rejectConnect = reject;
      let connected = false;
      sock.once('connect', () => {
        if (sock !== this.socket) return;
        this.rejectConnect = null;
        connected = true;
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          if (sock !== this.socket) return;
          try { this._onData(chunk); } catch (err) { this.close(err); }
        });
        resolve();
      });
      const fail = (err) => {
        if (!connected) reject(err);
        if (sock !== this.socket) return;
        if (connected) this.close(err);
        else {
          this.rejectConnect = null;
          this.socket = null;
        }
      };
      sock.once('error', fail);
      sock.once('close', () => fail(new Error('QMP socket closed')));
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
        this.waiters.shift().resolve(msg);
      } else {
        this._queued.push(msg);
      }
    }
  }

  _nextMessage(timeoutMs = 30000) {
    if (this.closed) return Promise.reject(this.closed);
    if (this._queued.length) return Promise.resolve(this._queued.shift());
    // Replies are ordered, not tagged. A late reply cannot safely be reused.
    const timer = setTimeout(() => this.close(new Error('Timed out waiting for QMP reply')), timeoutMs);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
      .finally(() => clearTimeout(timer));
  }

  async execute(command, args) {
    if (this.closed) throw this.closed;
    if (!this.socket) throw new Error('QMP not connected');
    const payload = args ? { execute: command, arguments: args } : { execute: command };
    this.socket.write(JSON.stringify(payload) + '\n');
    const resp = await this._nextMessage(command === 'pmemsave' ? 120000 : 30000);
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

  close(err = new Error('QMP client closed')) {
    if (this.closed) return;
    this.closed = err;
    this.rejectConnect?.(err);
    this.rejectConnect = null;
    for (const waiter of this.waiters.splice(0)) waiter.reject(err);
    this._queued.length = 0;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
