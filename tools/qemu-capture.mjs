import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { QmpClient } from './qmp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const diskPath = path.join(rootDir, 'disks', 'templeos.raw');
const baseDiskPath = path.join(rootDir, 'disks', 'templeos-base.raw');
const sockPath = path.join(rootDir, 'tmp', 'capture-qmp.sock');
const capDir = path.join(rootDir, 'captures');
const mode = process.argv[2] || 'first-boot';
const ramArgIdx = process.argv.indexOf('--ram-mb');
const ramMb = ramArgIdx >= 0 ? Number(process.argv[ramArgIdx + 1]) : 512;
if (!Number.isInteger(ramMb) || ramMb < 64 || ramMb > 2048) {
  throw new Error(`Invalid --ram-mb value: ${ramMb}`);
}
const suffix = ramMb === 512 ? '' : `-${ramMb}m`;
const rawSnapDir = path.join(rootDir, 'tmp', `raw-snapshot${suffix}`);
fs.mkdirSync(capDir, { recursive: true });
fs.mkdirSync(rawSnapDir, { recursive: true });

if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// When capturing an alternate RAM size (e.g. 128 MiB), boot directly from the immutable
// templeos-base.raw with snapshot=on so the pinned base disk is NEVER modified by a single byte!
const useReadOnlyBase = ramMb !== 512 && fs.existsSync(baseDiskPath);
const driveFile = useReadOnlyBase ? baseDiskPath : diskPath;
const driveOpts = useReadOnlyBase
  ? `file=${driveFile},format=raw,if=ide,index=0,media=disk,snapshot=on`
  : `file=${driveFile},format=raw,if=ide,index=0,media=disk,cache=writethrough`;

const args = [
  '-machine', 'pc,vmport=off',
  '-accel', 'tcg',
  '-cpu', 'qemu64',
  '-nic', 'none',
  '-smp', '1',
  '-m', String(ramMb),
  '-vga', 'std',
  '-display', 'none',
  '-rtc', 'base=2026-01-01T00:00:00,clock=vm',
  '-drive', driveOpts,
  '-boot', 'c',
  '-qmp', `unix:${sockPath},server,nowait`,
];

console.log(`Launching isolated QEMU (${mode}):`, 'qemu-system-x86_64', args.join(' '));
const qemu = spawn('qemu-system-x86_64', args, { stdio: ['ignore', 'pipe', 'pipe'] });
qemu.stderr.on('data', (d) => process.stderr.write(`[qemu stderr] ${d}`));

async function snap(qmp, pngName) {
  const ppm = path.join(rootDir, 'tmp', `${pngName}.ppm`);
  const png = path.join(capDir, `${pngName}.png`);
  const res = await qmp.screendumpPng(ppm, png);
  if (fs.existsSync(ppm)) fs.unlinkSync(ppm);
  console.log(`Captured ${png} (${res.width}x${res.height})`);
  return res;
}

try {
  const qmp = new QmpClient(sockPath);
  await qmp.connect();
  console.log('Connected to QMP.');

  function parseIrq14(irqText) {
    const m = irqText.match(/^\s*14:\s*(\d+)/m);
    return m ? Number(m[1]) : 0;
  }

  function isQuiescentPic(picText) {
    const isrs = [...picText.matchAll(/isr=([0-9a-f]{2})/gi)].map((m) => m[1].toLowerCase());
    return isrs.length >= 2 && isrs.every((v) => v === '00');
  }

  async function waitForQuiescentPrompt(maxWaitMs = 30000) {
    // 1. Wait until boot disk I/O (including AutoComplete) has completely settled (IRQ14 unchanged for 1.5s)
    const deadline = Date.now() + maxWaitMs;
    let prevIrq14 = parseIrq14(await qmp.hmp('info irq'));
    let stableChecks = 0;
    while (Date.now() < deadline) {
      await sleep(750);
      const curIrq14 = parseIrq14(await qmp.hmp('info irq'));
      if (curIrq14 === prevIrq14) {
        stableChecks++;
        if (stableChecks >= 2) break;
      } else {
        stableChecks = 0;
        prevIrq14 = curIrq14;
      }
    }
    // 2. Stop at a quiescent idle point (HLT=1, no active PIC ISR)
    for (let attempt = 0; attempt < 25; attempt++) {
      await qmp.execute('stop');
      const [regs, pic] = await Promise.all([
        qmp.hmp('info registers -a'),
        qmp.hmp('info pic'),
      ]);
      if (/HLT=1/.test(regs) && isQuiescentPic(pic)) {
        return;
      }
      await qmp.execute('cont');
      await sleep(80);
    }
    await qmp.execute('stop');
  }

  async function bootToCleanPrompt() {
    await sleep(2500);
    await qmp.sendKey(['1']); // Drive C from TempleOS Boot Loader
    await sleep(8000);        // Boot kernel, Adam, AutoComplete, and Tip of the Day
    await qmp.sendKey(['n']); // Answer "Take Tour(y or n)?" -> NO
    await sleep(2500);        // Allow Tour dismissal before checking disk quiescence
  }

  if (mode === 'first-boot') {
    await sleep(2500);
    await qmp.sendKey(['1']);
    await sleep(9000);
    await snap(qmp, 'qemu-hdd-boot-01');
    await qmp.sendKey(['n']);
    await sleep(3000);
    await snap(qmp, 'qemu-hdd-boot-02');
    await qmp.execute('quit');
  } else if (mode === 'reference-dir') {
    await bootToCleanPrompt();
    await snap(qmp, 'qemu-boot');
    await qmp.typeString('Dir;\n', 90);
    await sleep(2500);
    await snap(qmp, 'qemu-dir');
    await qmp.execute('quit');
  } else if (mode === 'capture') {
    await bootToCleanPrompt();
    await waitForQuiescentPrompt();
    console.log('Guest paused at quiescent prompt via QMP stop.');

    // Capture reference screenshot at exact snapshot instant
    await snap(qmp, `qemu-snapshot${suffix}`);

    // Measure IRQ delta over 1 second before/after? We capture HMP hardware & CPU state right now!
    const hmpCommands = [
      ['registers.txt', 'info registers -a'],
      ['pic.txt', 'info pic'],
      ['lapic.txt', 'info lapic'],
      ['ioapic.txt', 'info ioapic'],
      ['irq.txt', 'info irq'],
      ['mem.txt', 'info mem'],
      ['tlb.txt', 'info tlb'],
      ['mtree.txt', 'info mtree'],
      ['qtree.txt', 'info qtree'],
      ['block.txt', 'info block'],
      ['status.txt', 'info status'],
    ];

    for (const [file, cmd] of hmpCommands) {
      const out = await qmp.hmp(cmd);
      fs.writeFileSync(path.join(rawSnapDir, file), out, 'utf8');
      console.log(`Saved ${file} (${out.length} bytes)`);
    }

    // Dump full physical RAM via native QMP pmemsave
    const ramSizeBytes = ramMb * 1024 * 1024;
    const ramPath = path.join(rawSnapDir, 'ram.bin');
    if (fs.existsSync(ramPath)) fs.unlinkSync(ramPath);
    console.log(`Dumping ${ramMb} MiB physical RAM (${ramSizeBytes} bytes) to ${ramPath}...`);
    await qmp.execute('pmemsave', { val: 0, size: ramSizeBytes, filename: ramPath });
    console.log(`RAM dump complete: ${fs.statSync(ramPath).size} bytes`);

    if (!useReadOnlyBase) {
      // Copy consistent base disk while guest is paused (cache=writethrough)
      fs.copyFileSync(diskPath, baseDiskPath);
      console.log(`Copied consistent base disk to ${baseDiskPath} (${fs.statSync(baseDiskPath).size} bytes)`);
    } else {
      console.log(`Preserved immutable base disk ${baseDiskPath} untouched (QEMU snapshot=on).`);
    }

    // Capture a second IRQ sample after 2s of running so we can confirm exact timer IRQ0 frequency!
    await qmp.execute('cont');
    await sleep(2000);
    await qmp.execute('stop');
    const irqAfter = await qmp.hmp('info irq');
    fs.writeFileSync(path.join(rawSnapDir, 'irq-plus-2s.txt'), irqAfter, 'utf8');
    const regsAfter = await qmp.hmp('info registers -a');
    fs.writeFileSync(path.join(rawSnapDir, 'registers-plus-2s.txt'), regsAfter, 'utf8');

    await qmp.execute('quit');
  }

  qmp.close();
} finally {
  await sleep(500);
  if (!qemu.killed) qemu.kill('SIGTERM');
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
}
