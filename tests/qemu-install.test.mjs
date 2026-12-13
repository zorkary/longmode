import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectIso, requireVerifiedIso } from '../tools/verify-iso.mjs';
import { installerAlphabet, waitForReboot, runCli, runSession, stageDisk } from '../tools/qemu-install.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('every ISO digest is mandatory even when all the others match', () => {
  const report = {
    size: 17350656,
    md5: '2facf5d7cfa08de4c47aede4a64cfb44',
    sha1: '411287597741d045a1860d25a15aaad2a7fc2151',
    crc32: '1430e0ab',
    sha256: '5d0fc944e5d89c155c0fc17c148646715bc1db6fa5750c0b913772cfec19ba26',
  };
  requireVerifiedIso(report);
  for (const key of Object.keys(report)) {
    assert.throws(() => requireVerifiedIso({ ...report, [key]: 'wrong' }), /VERIFICATION FAILED/);
  }
  assert.equal(inspectIso(Buffer.from('synthetic')).verified.sha256, false);
});

test('invalid media stops install and probe before disk setup', async (t) => {
  const dir = fixture(t);
  fs.mkdirSync(path.join(dir, 'images'));
  fs.writeFileSync(path.join(dir, 'images', 'TempleOS.ISO'), 'invalid');
  for (const args of [[], ['install', '128', '--replace'], ['probe']]) {
    await assert.rejects(runCli(args, dir), /VERIFICATION FAILED/);
  }
  assert.deepEqual(fs.readdirSync(dir), ['images']);
});

// Encode character numbers as dots; no font, screenshots or guest needed.
function frame(text) {
  const rgba = Buffer.alloc(640 * 480 * 4);
  for (let x = 0; x < text.length; x++) {
    if (text[x] === ' ') continue;
    for (let bit = 0; bit < 7; bit++) {
      if (text.charCodeAt(x) & (1 << bit)) rgba[(640 * 81 + 16 + x * 8 + bit) * 4] = 255;
    }
  }
  return { width: 640, height: 480, rgba };
}

test('completion requires consecutive matching reboot questions, not quiet pixels', async () => {
  const boot = frame('Install onto hard drive (y or n)?');
  const alphabet = installerAlphabet(boot);
  assert.ok(alphabet);
  const done = frame('Reboot Now(y or n)?');
  for (const stale of [frame(''), boot, frame('Reboot Now (n or y)?'), frame('Reboot Not (y or n)?')]) {
    await assert.rejects(waitForReboot(alphabet, () => stale, 3), /Timed out/);
  }
  const frames = [done, boot, done, done];
  await waitForReboot(alphabet, () => frames.shift(), 4);
  assert.equal(frames.length, 0);
});

test('early clean exit, spawn failure and hung QMP all abort', async () => {
  for (const event of ['exit', 'error', 'hang']) {
    const child = new EventEmitter();
    let closed = false;
    const qmp = {
      connect() {
        if (event === 'exit') child.emit('exit', 0, null);
        if (event === 'error') child.emit('error', new Error('spawn failed'));
        return new Promise(() => {});
      },
      close() { closed = true; },
    };
    await assert.rejects(runSession(child, qmp, '.', false, 10), /Unexpected QEMU exit|spawn failed|Timed out/);
    assert.ok(closed);
  }
});

test('even after the prompt, quit needs both acknowledgement and a clean exit', async () => {
  for (const failure of ['exit', 'ack', null]) {
    const child = new EventEmitter();
    const keys = [];
    const boot = frame('Install onto hard drive(y or n)?');
    const done = frame('Reboot Now (y or n)?');
    const qmp = {
      async connect() {},
      async screendumpPng() { return keys.length ? done : boot; },
      async sendKey([key]) { keys.push(key); },
      async execute(command) {
        assert.equal(command, 'quit');
        child.emit('exit', failure === 'exit' ? 1 : 0, null);
        if (failure === 'ack') return new Promise(() => {});
      },
      close() {},
    };
    const session = runSession(child, qmp, '.', false, 50, async () => {});
    if (failure) await assert.rejects(session, /Unexpected QEMU exit|Timed out: QEMU shutdown/);
    else await session;
    assert.deepEqual(keys, ['y', 'y', 'spc', 'n']);
  }
});

function build(dir) {
  assert.equal(fs.statSync(dir).mode & 0o077, 0);
  const bytes = Buffer.alloc(512);
  bytes[0] = 1;
  bytes.writeUInt16LE(0xaa55, 510);
  fs.writeFileSync(path.join(dir, 'new.raw'), bytes);
}

test('replacement is opt-in and failures leave the original intact', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'disk.raw');
  fs.writeFileSync(file, 'previous');
  await assert.rejects(stageDisk(file, false, 512, build), /Refusing/);
  await assert.rejects(stageDisk(file, true, 512, (stage) => {
    build(stage);
    throw new Error('session failed');
  }), /session failed/);
  await assert.rejects(stageDisk(file, true, 1024, build), /Invalid installed disk/);
  assert.deepEqual(fs.readdirSync(dir), ['disk.raw']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
  await stageDisk(file, true, 512, build);
  assert.equal(fs.statSync(file).size, 512);
});

test('first install publishes only once and cannot clobber a racing writer', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'disk.raw');
  await assert.rejects(stageDisk(file, false, 512, (stage) => {
    build(stage);
    fs.writeFileSync(file, 'winner');
  }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'winner');
  await stageDisk(path.join(dir, 'fresh.raw'), false, 512, build);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['disk.raw', 'fresh.raw']);
});
