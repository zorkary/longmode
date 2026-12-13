import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { QmpClient } from './qmp.mjs';
import { inspectIso, requireVerifiedIso } from './verify-iso.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Normalize each 8x8 glyph to a two-color mask, independent of text color.
// Learn the shared letters and punctuation from the live CD's own question.
function glyphRows({ rgba, width, height }) {
  if (width !== 640 || height !== 480 || rgba.length !== width * height * 4) {
    throw new Error('Unexpected installer display');
  }
  const rows = [];
  for (let y = 0; y < height; y += 8) {
    const row = [];
    for (let x = 0; x < width; x += 8) {
      const start = (y * width + x) * 4;
      let mask = '';
      for (let dy = 0; dy < 8; dy++) {
        for (let dx = 0; dx < 8; dx++) {
          const i = start + (dy * width + dx) * 4;
          mask += rgba[i] === rgba[start] && rgba[i + 1] === rgba[start + 1] &&
            rgba[i + 2] === rgba[start + 2] ? '0' : '1';
        }
      }
      row.push(mask.includes('1') ? mask : '');
    }
    rows.push(row);
  }
  return rows;
}

function findQuestion(frame, phrase, known = new Map([[' ', '']])) {
  for (const row of glyphRows(frame)) {
    for (const gap of ['', ' ']) {
      const text = phrase + gap + '(y or n)?';
      for (let x = 0; x <= row.length - text.length; x++) {
        if (!row[x] || row[x + phrase.length + gap.length + 2]) continue;
        const alphabet = new Map(known);
        const used = new Set(known.values());
        let i = 0;
        for (; i < text.length; i++) {
          const glyph = row[x + i];
          const ch = text[i];
          if (alphabet.has(ch)) {
            if (alphabet.get(ch) !== glyph) break;
          } else {
            if (used.has(glyph)) break;
            alphabet.set(ch, glyph);
            used.add(glyph);
          }
        }
        if (i === text.length) return alphabet;
      }
    }
  }
  return null;
}

export function installerAlphabet(frame) {
  return findQuestion(frame, 'onto hard drive');
}

export async function waitForReboot(alphabet, nextFrame, attempts = 45) {
  if (!alphabet) throw new Error('Missing install prompt');
  const deadline = performance.now() + 150000;
  let previous = null;
  for (let i = 0; i < attempts; i++) {
    const frame = await nextFrame();
    if (performance.now() >= deadline) break;
    const match = findQuestion(frame, 'Reboot Now', alphabet);
    if (match && previous && [...match].every(([ch, mask]) => previous.get(ch) === mask)) return;
    previous = match;
  }
  throw new Error('Timed out waiting for Reboot Now (y or n)?');
}

async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out: ' + label)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runSession(child, qmp, dir, probe, timeout = 20000, delay = sleep) {
  let quitting = false;
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (quitting && code === 0 && !signal) resolve();
      else reject(new Error('Unexpected QEMU exit: ' + (signal || code)));
    });
  });
  const step = (promise, label) => bounded(Promise.race([promise, exited]), timeout, label);
  const pause = (ms) => step(delay(ms), 'guest delay');
  const snap = () => step(qmp.screendumpPng(
    path.join(dir, 'screen.ppm'), path.join(dir, 'screen.png'),
  ), 'screen capture');
  const send = (key) => step(qmp.sendKey([key]), 'send key');
  try {
    await step(qmp.connect(), 'QMP connect');
    await pause(8000);
    const boot = await snap();
    if (!probe) {
      const alphabet = installerAlphabet(boot);
      if (!alphabet) throw new Error('Missing install prompt');
      await send('y');
      await pause(2000);
      await send('y');
      await pause(2000);
      await send('spc');
      await waitForReboot(alphabet, async () => {
        await pause(3000);
        return snap();
      });
      await send('n');
      await pause(1500);
    }
    quitting = true;
    await bounded(Promise.all([qmp.execute('quit'), exited]), timeout, 'QEMU shutdown');
  } finally {
    qmp.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await bounded(exited.catch(() => {}), timeout, 'QEMU cleanup');
    }
  }
}

function cleanup(dir, names) {
  try {
    for (const name of names) fs.rmSync(path.join(dir, name), { force: true });
    fs.rmdirSync(dir);
  } catch {
    console.warn('Could not remove private installer staging files');
  }
}

async function launch(dir, probe) {
  const sockets = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-'));
  try {
    const sockPath = path.resolve(sockets, 'qmp');
    if (Buffer.byteLength(sockPath) >= 104) throw new Error('QMP socket path too long');
    const args = [
      '-machine', 'pc',
      '-accel', 'tcg',
      '-cpu', 'qemu64',
      '-nic', 'none',
      '-smp', '1',
      '-m', '512',
      '-vga', 'std',
      '-display', 'none',
      '-rtc', 'base=2026-01-01T00:00:00,clock=vm',
      '-drive', 'file=new.raw,format=raw,if=ide,index=0,media=disk',
      '-drive', 'file=verified.iso,format=raw,if=ide,index=2,media=cdrom,readonly=on',
      '-boot', 'd',
      '-qmp', `unix:${sockPath.replaceAll(',', ',,')},server,nowait`,
    ];
    const qmp = new QmpClient(sockPath);
    const child = spawn('qemu-system-x86_64', args, { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
    await runSession(child, qmp, dir, probe);
  } finally {
    cleanup(sockets, ['qmp']);
  }
}

function checkDisk(file, bytes) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid staged disk');
  const fd = fs.openSync(file, 'r+');
  try {
    const sector = Buffer.alloc(512);
    if (fs.fstatSync(fd).size !== bytes || fs.readSync(fd, sector) !== 512 ||
        sector.readUInt16LE(510) !== 0xaa55 || !sector.subarray(0, 446).some(Boolean)) {
      throw new Error('Invalid installed disk size or boot sector');
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export async function stageDisk(target, replace, bytes, build) {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('Invalid disk directory');
  const original = fs.lstatSync(target, { throwIfNoEntry: false });
  if (original && (!replace || !original.isFile())) {
    throw new Error('Refusing to replace existing disk; --replace requires a regular file');
  }
  const dir = fs.mkdtempSync(path.join(parent, '.install-'));
  const staged = path.join(dir, 'new.raw');
  try {
    await build(dir);
    checkDisk(staged, bytes);
    if (original) {
      const current = fs.lstatSync(target);
      if (current.dev !== original.dev || current.ino !== original.ino ||
          current.ctimeMs !== original.ctimeMs) throw new Error('Destination changed during installation');
      fs.renameSync(staged, target);
    } else {
      // Same filesystem, atomic create-only even if another install just won.
      fs.linkSync(staged, target);
    }
  } finally {
    cleanup(dir, ['verified.iso', 'screen.ppm', 'screen.png', 'new.raw']);
  }
}

export async function runCli(argv, root = rootDir) {
  const replace = argv.includes('--replace');
  const [mode = 'install', size = '128', ...extra] = argv.filter((arg) => arg !== '--replace');
  const mb = Number(size);
  const probe = mode === 'probe';
  if ((!probe && mode !== 'install') || (probe && replace) || extra.length ||
      !Number.isSafeInteger(mb * 1048576) || !Number.isInteger(mb) || mb <= 0) {
    throw new Error('Usage: qemu-install.mjs [install|probe] [sizeMiB] [--replace]');
  }

  const data = fs.readFileSync(path.join(root, 'images', 'TempleOS.ISO'));
  requireVerifiedIso(inspectIso(data));
  const build = async (dir) => {
    // Boot exactly the verified bytes, never reopen the user-supplied path.
    fs.writeFileSync(path.join(dir, 'verified.iso'), data, { flag: 'wx', mode: 0o400 });
    execFileSync('qemu-img', ['create', '-f', 'raw', 'new.raw', mb + 'M'], {
      cwd: dir, stdio: 'inherit', timeout: 30000, killSignal: 'SIGKILL',
    });
    fs.chmodSync(path.join(dir, 'new.raw'), 0o600);
    await launch(dir, probe);
  };
  if (probe) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-probe-'));
    try {
      await build(dir);
    } finally {
      cleanup(dir, ['verified.iso', 'screen.ppm', 'screen.png', 'new.raw']);
    }
    return;
  }
  await stageDisk(path.join(root, 'disks', 'templeos.raw'), replace, mb * 1048576, build);
  console.log('Installed disks/templeos.raw');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
