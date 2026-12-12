import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { QmpClient } from './qmp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isoPath = path.join(rootDir, 'images', 'TempleOS.ISO');
const diskPath = path.join(rootDir, 'disks', 'templeos.raw');
const sockPath = path.join(rootDir, 'tmp', 'install-qmp.sock');
const capDir = path.join(rootDir, 'captures', 'install');
for (const dir of [capDir, path.dirname(sockPath), path.dirname(diskPath)]) {
  fs.mkdirSync(dir, { recursive: true });
}

if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

const mode = process.argv[2] || 'install';
const diskSizeMb = Number(process.argv[3] || 128);

if (mode === 'install') {
  if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
  execFileSync('qemu-img', ['create', '-f', 'raw', diskPath, `${diskSizeMb}M`], { stdio: 'inherit' });
}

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
  '-drive', `file=${diskPath},format=raw,if=ide,index=0,media=disk`,
  '-drive', `file=${isoPath},format=raw,if=ide,index=2,media=cdrom,readonly=on`,
  '-boot', 'd',
  '-qmp', `unix:${sockPath},server,nowait`,
];

console.log('Launching isolated QEMU:', 'qemu-system-x86_64', args.join(' '));
const qemu = spawn('qemu-system-x86_64', args, { stdio: ['ignore', 'pipe', 'pipe'] });
qemu.stderr.on('data', (d) => process.stderr.write(`[qemu stderr] ${d}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function snap(qmp, name) {
  const ppm = path.join(rootDir, 'tmp', `${name}.ppm`);
  const png = path.join(capDir, `${name}.png`);
  const res = await qmp.screendumpPng(ppm, png);
  if (fs.existsSync(ppm)) fs.unlinkSync(ppm);
  console.log(`Captured ${png} (${res.width}x${res.height})`);
  return res;
}

function bodyRgbaHash(rgba, width, height) {
  // Hash rows 24..height-16, ignoring bright yellow blinking cursor pixels (R>200,G>200,B<80)
  let h = 2166136261;
  for (let y = 24; y < height - 16; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      if (r > 200 && g > 200 && b < 80) continue; // ignore blinking cursor
      h ^= r ^ (g << 8) ^ (b << 16);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

async function waitStable(qmp, tag, maxWaitMs = 30000, pollMs = 1500) {
  let prev = null;
  let sameCount = 0;
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await sleep(pollMs);
    const { rgba } = await snap(qmp, `${tag}-poll`);
    const h = rgbaHash(rgba);
    console.log(`  [${tag}] t=${((Date.now() - start) / 1000).toFixed(1)}s hash=${h}`);
    if (h === prev) {
      sameCount++;
      if (sameCount >= 2) return;
    } else {
      sameCount = 0;
      prev = h;
    }
  }
}

try {
  const qmp = new QmpClient(sockPath);
  await qmp.connect();
  console.log('Connected to QMP.');

  // Wait for Live CD boot to reach installer prompt
  await sleep(8000);
  await snap(qmp, '01-boot');

  if (mode === 'probe') {
    await qmp.execute('quit');
  } else {
    // TempleOS Live CD installer prompts:
    // 1. "Install onto hard drive (y or n)?" -> 'y'
    await qmp.sendKey(['y']);
    await sleep(2000);
    await snap(qmp, '02-after-y1');

    // 2. "Are you installing inside VMware, QEMU, VirtualBox or a similar VM (y or n)?" -> 'y'
    await qmp.sendKey(['y']);
    await sleep(2000);
    await snap(qmp, '03-after-y2');

    // 3. "It's normal for this to freeze for a moment or two. Press a key." -> 'spc'
    await qmp.sendKey(['spc']);
    await sleep(3000);
    await snap(qmp, '04-installing');

    // Wait for partitioning, formatting, copying, and compiling to finish
    // (Under TCG on Apple Silicon, copying 17MB + compiling kernel takes ~20-60s)
    let prev = null;
    let same = 0;
    for (let i = 0; i < 45; i++) {
      await sleep(3000);
      const { rgba, width, height } = await snap(qmp, `05-progress-${String(i).padStart(2, '0')}`);
      const h = bodyRgbaHash(rgba, width, height);
      console.log(`  [install] step=${i} hash=${h}`);
      if (h === prev) {
        same++;
        if (same >= 2) {
          console.log('Screen stabilized!');
          break;
        }
      } else {
        same = 0;
        prev = h;
      }
    }
    await snap(qmp, '06-done-prompt');
    await qmp.sendKey(['n']); // Answer 'n' to "Reboot Now (y or n)?"
    await sleep(1500);
    await qmp.execute('quit');
  }

  qmp.close();
} finally {
  await sleep(500);
  if (!qemu.killed) qemu.kill('SIGTERM');
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
}
