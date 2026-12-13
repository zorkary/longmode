import fs from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { QmpClient } from './qmp.mjs';
import { bootScreen } from './guest-screen.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForShell(nextFrame, declineTour, attempts = 120) {
  let previous = 'booting';
  let answered = false;
  for (let i = 0; i < attempts; i++) {
    const state = bootScreen(await nextFrame());
    if (state === 'shell' && previous === 'shell') return;
    if (state === 'tour' && previous === 'tour' && !answered) {
      await declineTour();
      answered = true;
    }
    previous = state;
  }
  throw new Error('Timed out waiting for the TempleOS shell after startup');
}

export function parseIrq14Counters(irqText) {
  if (typeof irqText !== 'string' || irqText.trim().length === 0) {
    throw new Error('QEMU quiescence check failed: empty or missing "info irq" output');
  }
  const values = [];
  for (const line of irqText.split(/\r?\n/)) {
    const m = line.match(/^\s*14:(.*)$/);
    if (!m) continue;
    const rhs = m[1].trim();
    if (!/^\d+$/.test(rhs)) {
      throw new Error(`QEMU quiescence check failed: unparseable IRQ14 counter line (${JSON.stringify(line.trim())})`);
    }
    const val = Number(rhs);
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error(`QEMU quiescence check failed: out-of-range IRQ14 counter (${rhs})`);
    }
    values.push(val);
  }
  if (values.length === 0) {
    throw new Error('QEMU quiescence check failed: missing IRQ14 counter in "info irq" output');
  }
  return values;
}

export function parseIrq14(irqText) {
  return Math.max(...parseIrq14Counters(irqText));
}

export function parseHltState(regsText) {
  if (typeof regsText !== 'string' || regsText.trim().length === 0) {
    throw new Error('QEMU quiescence check failed: empty or missing "info registers -a" output');
  }
  const rawMatch = regsText.match(/\bHLT=([^\s]+)/);
  if (!rawMatch) {
    throw new Error('QEMU quiescence check failed: missing HLT flag in "info registers -a" output');
  }
  if (rawMatch[1] !== '0' && rawMatch[1] !== '1') {
    throw new Error(`QEMU quiescence check failed: unparseable HLT flag (HLT=${rawMatch[1]})`);
  }
  return rawMatch[1] === '1';
}

function parseSinglePicLine(picText, name) {
  const lineMatch = picText.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, 'im'));
  if (!lineMatch) {
    throw new Error(`QEMU quiescence check failed: missing ${name} line in "info pic" output`);
  }
  const body = lineMatch[1];
  const isrMatch = body.match(/\bisr=([0-9a-f]{2})\b/i);
  if (!isrMatch) {
    throw new Error(`QEMU quiescence check failed: missing or unparseable ${name} isr field in "info pic" output`);
  }
  const isr = parseInt(isrMatch[1], 16);

  const rawIrr = body.match(/\birr=([^\s]+)/i);
  const rawImr = body.match(/\bimr=([^\s]+)/i);
  let irr = null;
  let imr = null;
  if (rawIrr) {
    if (!/^[0-9a-f]{2}$/i.test(rawIrr[1])) {
      throw new Error(`QEMU quiescence check failed: unparseable ${name} irr field (irr=${rawIrr[1]})`);
    }
    irr = parseInt(rawIrr[1], 16);
  }
  if (rawImr) {
    if (!/^[0-9a-f]{2}$/i.test(rawImr[1])) {
      throw new Error(`QEMU quiescence check failed: unparseable ${name} imr field (imr=${rawImr[1]})`);
    }
    imr = parseInt(rawImr[1], 16);
  }
  const pendingUnmasked = (irr !== null && imr !== null) ? (irr & (~imr & 0xff)) : 0;

  return {
    isr,
    irr,
    imr,
    pendingUnmasked,
    idle: isr === 0 && pendingUnmasked === 0,
  };
}

export function parsePicState(picText) {
  if (typeof picText !== 'string' || picText.trim().length === 0) {
    throw new Error('QEMU quiescence check failed: empty or missing "info pic" output');
  }
  const pic0 = parseSinglePicLine(picText, 'pic0');
  const pic1 = parseSinglePicLine(picText, 'pic1');
  return {
    pic0,
    pic1,
    bothIdle: pic0.idle && pic1.idle,
  };
}

function countersEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatPicDiag(picState) {
  const fmt = (name, p) =>
    `${name}(isr=0x${p.isr.toString(16).padStart(2, '0')}, pendingUnmasked=0x${p.pendingUnmasked.toString(16).padStart(2, '0')})`;
  return `${fmt('pic0', picState.pic0)}, ${fmt('pic1', picState.pic1)}`;
}

export async function waitForQuiescentPrompt(qmp, options = {}) {
  const {
    maxWaitMs = 30000,
    quietWindowMs = 1500,
    pollIntervalMs = 750,
    maxStopAttempts = 25,
    retryDelayMs = 80,
    now = () => performance.now(),
    sleep = defaultSleep,
  } = options;

  // 1. Require parseable IRQ14 and wait until disk I/O stays quiet for at least quietWindowMs (1.5 s).
  let quietCounters = parseIrq14Counters(await qmp.hmp('info irq'));
  const startMs = now();
  const deadlineMs = startMs + maxWaitMs;
  let quietSinceMs = startMs;
  let stableSamples = 0;
  let diskQuiet = false;

  while (now() < deadlineMs) {
    await sleep(pollIntervalMs);
    const curCounters = parseIrq14Counters(await qmp.hmp('info irq'));
    if (countersEqual(curCounters, quietCounters)) {
      stableSamples++;
      if ((now() - quietSinceMs) >= quietWindowMs && stableSamples >= 2) {
        diskQuiet = true;
        break;
      }
    } else {
      quietCounters = curCounters;
      quietSinceMs = now();
      stableSamples = 0;
    }
  }

  if (!diskQuiet) {
    const lastCount = Math.max(...quietCounters);
    throw new Error(
      `QEMU quiescence check failed: disk IRQ14 did not remain quiet for ${quietWindowMs} ms within ${maxWaitMs} ms (last IRQ14=${lastCount})`
    );
  }

  // 2. Stop and require HLT=1, both PICs idle, and unchanged IRQ14 at the SAME stopped sample.
  let lastHalted = false;
  let lastPicState = null;
  let sawHalted = false;
  let sawPicIdle = false;

  for (let attempt = 1; attempt <= maxStopAttempts; attempt++) {
    await qmp.execute('stop');
    const regs = await qmp.hmp('info registers -a');
    const pic = await qmp.hmp('info pic');
    const irq = await qmp.hmp('info irq');

    const halted = parseHltState(regs);
    const picState = parsePicState(pic);
    const stoppedCounters = parseIrq14Counters(irq);

    if (!countersEqual(stoppedCounters, quietCounters)) {
      throw new Error(
        `QEMU quiescence check failed: late disk activity resumed after quiet window ` +
        `(quiet IRQ14=${Math.max(...quietCounters)}, stopped IRQ14=${Math.max(...stoppedCounters)})`
      );
    }

    lastHalted = halted;
    lastPicState = picState;
    if (halted) sawHalted = true;
    if (picState.bothIdle) sawPicIdle = true;

    if (halted && picState.bothIdle) {
      return {
        irq14: Math.max(...stoppedCounters),
        irq14Counters: stoppedCounters,
        halted: true,
        pic: picState,
        attempts: attempt,
        regs,
        picText: pic,
        irqText: irq,
      };
    }

    if (attempt < maxStopAttempts) {
      await qmp.execute('cont');
      await sleep(retryDelayMs);
    }
  }

  const reasons = [];
  if (!sawHalted) {
    reasons.push('HLT=1 was never observed (last HLT=0)');
  }
  if (!sawPicIdle) {
    reasons.push(`PIC remained busy (${lastPicState ? formatPicDiag(lastPicState) : 'unavailable'})`);
  }
  if (sawHalted && sawPicIdle) {
    reasons.push(
      `HLT=1 and idle PICs were never observed at the same stopped sample ` +
      `(last HLT=${lastHalted ? 1 : 0}, ${lastPicState ? formatPicDiag(lastPicState) : 'unavailable'})`
    );
  }
  throw new Error(
    `QEMU quiescence check failed after ${maxStopAttempts} stop attempts: ${reasons.join('; ')}`
  );
}

function ensureDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid output directory');
}

function checkFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid capture file');
  return Boolean(stat);
}

function checkSnapshotDir(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Invalid snapshot directory');
  return Boolean(stat);
}

function replaceDirectoryAtomically(stageDir, targetDir) {
  const backupDir = `${stageDir}.bak`;
  const hadExisting = checkSnapshotDir(targetDir);
  if (hadExisting) {
    fs.renameSync(targetDir, backupDir);
  }
  try {
    fs.renameSync(stageDir, targetDir);
  } catch (err) {
    if (hadExisting && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, targetDir);
    }
    throw err;
  }
  if (hadExisting && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

export async function captureQuiescentSnapshot(qmp, opts) {
  const {
    rawSnapDir,
    capDir,
    tmpDir,
    ramMb,
    suffix,
    diskPath,
    baseDiskPath,
    useReadOnlyBase = false,
    quiescenceOptions = {},
    postSampleDelayMs = 2000,
    sleep = defaultSleep,
    log = () => {},
  } = opts;

  if (!Number.isInteger(ramMb) || ramMb <= 0 || ramMb > 512) throw new Error('Invalid capture RAM size');
  if (!/^(?:-\d+m)?$/.test(suffix) || rawSnapDir !== path.join(tmpDir, `raw-snapshot${suffix}`)) {
    throw new Error('Invalid snapshot destination');
  }
  // Fail closed BEFORE creating or modifying any snapshot artifact on disk.
  const quiescence = await waitForQuiescentPrompt(qmp, { ...quiescenceOptions, sleep });
  log(
    `Guest paused at quiescent prompt via QMP stop ` +
    `(attempts=${quiescence.attempts}, IRQ14=${quiescence.irq14}, HLT=1, pic0/pic1 idle).`
  );

  const finalPng = path.join(capDir, `qemu-snapshot${suffix}.png`);
  function checkOutputs() {
    ensureDirectory(tmpDir);
    ensureDirectory(capDir);
    ensureDirectory(path.dirname(baseDiskPath));
    checkSnapshotDir(rawSnapDir);
    checkFile(baseDiskPath);
    checkFile(finalPng);
  }
  checkOutputs();
  const stageDir = fs.mkdtempSync(path.join(tmpDir, `raw-snapshot${suffix}.staging-`));
  const stagePpm = path.join(stageDir, `qemu-snapshot${suffix}.ppm`);
  const stagePng = path.join(stageDir, `qemu-snapshot${suffix}.png`);
  let diskStage;
  let stageBaseDisk;

  try {
    // Capture reference screenshot at exact snapshot instant into staging dir.
    const screenRes = await qmp.screendumpPng(stagePpm, stagePng);
    if (fs.existsSync(stagePpm)) fs.unlinkSync(stagePpm);
    log(`Staged screenshot (${screenRes.width}x${screenRes.height})`);

    const preCaptured = new Map([
      ['registers.txt', quiescence.regs],
      ['pic.txt', quiescence.picText],
      ['irq.txt', quiescence.irqText],
    ]);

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
      const out = preCaptured.has(file) ? preCaptured.get(file) : await qmp.hmp(cmd);
      fs.writeFileSync(path.join(stageDir, file), out, 'utf8');
      log(`Saved ${file} (${out.length} bytes)`);
    }

    // Dump full physical RAM via native QMP pmemsave into staging dir.
    const ramSizeBytes = ramMb * 1024 * 1024;
    const stageRamPath = path.join(stageDir, 'ram.bin');
    log(`Dumping ${ramMb} MiB physical RAM (${ramSizeBytes} bytes) to ${stageRamPath}...`);
    await qmp.execute('pmemsave', { val: 0, size: ramSizeBytes, filename: stageRamPath });
    log(`RAM dump complete: ${fs.statSync(stageRamPath).size} bytes`);

    if (!useReadOnlyBase) {
      checkFile(diskPath);
      diskStage = fs.mkdtempSync(path.join(path.dirname(baseDiskPath), '.capture-'));
      stageBaseDisk = path.join(diskStage, 'base.raw');
      fs.copyFileSync(diskPath, stageBaseDisk, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(stageBaseDisk, 0o600);
      log(`Staged consistent base disk (${fs.statSync(stageBaseDisk).size} bytes)`);
    } else {
      log(`Preserved immutable base disk ${baseDiskPath} untouched (QEMU snapshot=on).`);
    }

    // Capture a second IRQ sample after 2s of running to confirm timer IRQ0 frequency.
    await qmp.execute('cont');
    await sleep(postSampleDelayMs);
    await qmp.execute('stop');
    const irqAfter = await qmp.hmp('info irq');
    fs.writeFileSync(path.join(stageDir, 'irq-plus-2s.txt'), irqAfter, 'utf8');
    const regsAfter = await qmp.hmp('info registers -a');
    fs.writeFileSync(path.join(stageDir, 'registers-plus-2s.txt'), regsAfter, 'utf8');

    // Recheck destinations after the asynchronous capture, before the first rename.
    checkOutputs();
    fs.chmodSync(stagePng, 0o600);
    fs.renameSync(stagePng, finalPng);
    if (!useReadOnlyBase && stageBaseDisk) {
      fs.renameSync(stageBaseDisk, baseDiskPath);
    }
    replaceDirectoryAtomically(stageDir, rawSnapDir);
    log(`Committed snapshot directory ${rawSnapDir} and ${finalPng}`);

    return { quiescence, screenshot: finalPng, rawSnapDir };
  } finally {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    if (diskStage) fs.rmSync(diskStage, { recursive: true, force: true });
  }
}

export async function withCaptureSocket(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-'));
  const sockPath = path.resolve(dir, 'qmp');
  try {
    if (Buffer.byteLength(sockPath) >= 104) throw new Error('QMP socket path too long');
    return await run(sockPath);
  } finally {
    fs.rmSync(sockPath, { force: true });
    fs.rmdirSync(dir);
  }
}

export function captureArgs(disk, useReadOnlyBase, sockPath, ramMb) {
  const driveFile = disk.replaceAll(',', ',,');
  const driveOpts = useReadOnlyBase
    ? `file=${driveFile},format=raw,if=ide,index=0,media=disk,snapshot=on`
    : `file=${driveFile},format=raw,if=ide,index=0,media=disk,cache=writethrough`;

  return [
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
    '-qmp', `unix:${sockPath.replaceAll(',', ',,')},server,nowait`,
  ];
}

export async function runCli(argv, root = rootDir) {
  const diskPath = path.join(root, 'disks', 'templeos.raw');
  const baseDiskPath = path.join(root, 'disks', 'templeos-base.raw');
  const tmpDir = path.join(root, 'tmp');
  const capDir = path.join(root, 'captures');
  const [mode = 'first-boot', flag, value] = argv;
  if (!['first-boot', 'reference-dir', 'capture'].includes(mode) ||
      (argv.length > 1 && (flag !== '--ram-mb' || argv.length !== 3))) {
    throw new Error('Usage: qemu-capture.mjs [first-boot|reference-dir|capture] [--ram-mb MiB]');
  }
  const ramMb = flag ? Number(value) : 512;
  if (!Number.isInteger(ramMb) || ramMb < 64 || ramMb > 512) {
    throw new Error(`Invalid --ram-mb value: ${ramMb}`);
  }
  const suffix = ramMb === 512 ? '' : `-${ramMb}m`;
  const rawSnapDir = path.join(tmpDir, `raw-snapshot${suffix}`);
  ensureDirectory(tmpDir);
  ensureDirectory(capDir);
  if (!fs.lstatSync(path.dirname(diskPath)).isDirectory()) throw new Error('Invalid disk directory');
  if (mode === 'capture') {
    checkSnapshotDir(rawSnapDir);
    checkFile(path.join(capDir, `qemu-snapshot${suffix}.png`));
  }

  // When capturing an alternate RAM size (e.g. 256 MiB), boot directly from the immutable
  // templeos-base.raw with snapshot=on so the pinned base disk is never modified.
  const useReadOnlyBase = checkFile(baseDiskPath) && ramMb !== 512;
  if (!useReadOnlyBase && !checkFile(diskPath)) throw new Error('Missing installed disk');

  async function launch(sockPath) {
    const args = captureArgs(useReadOnlyBase ? baseDiskPath : diskPath, useReadOnlyBase, sockPath, ramMb);
    const qmp = new QmpClient(sockPath);
    const qemu = spawn('qemu-system-x86_64', args, { stdio: ['ignore', 'ignore', 'inherit'] });
    qemu.once('error', (err) => qmp.close(err));
    qemu.once('exit', () => {
      // A successful quit reply may still be buffered on the socket.
      if (!qmp.socket) qmp.close(new Error('QEMU exited'));
    });
    try {
      await capture(qmp);
      if (qemu.exitCode === null && qemu.signalCode === null) {
        await once(qemu, 'exit', { signal: AbortSignal.timeout(5000) });
      }
      if (qemu.exitCode !== 0) throw new Error('Unexpected QEMU exit');
    } finally {
      qmp.close();
      if (qemu.pid && qemu.exitCode === null && qemu.signalCode === null) {
        qemu.kill('SIGKILL');
        await once(qemu, 'exit', { signal: AbortSignal.timeout(5000) });
      }
    }
  }

  async function snap(qmp, pngName) {
    ensureDirectory(capDir);
    const png = path.join(capDir, `${pngName}.png`);
    checkFile(png);
    const stage = fs.mkdtempSync(path.join(capDir, '.capture-'));
    try {
      const staged = path.join(stage, 'screen.png');
      const res = await qmp.screendumpPng(path.join(stage, 'screen.ppm'), staged);
      ensureDirectory(capDir);
      checkFile(png);
      fs.chmodSync(staged, 0o600);
      fs.renameSync(staged, png);
      console.log(`Captured ${png} (${res.width}x${res.height})`);
      return res;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  async function bootToCleanPrompt(qmp) {
    await defaultSleep(2500);
    await qmp.sendKey(['1']); // Drive C from TempleOS Boot Loader
    const stage = fs.mkdtempSync(path.join(tmpDir, '.prompt-'));
    try {
      await waitForShell(async () => {
        await defaultSleep(500);
        return qmp.screendumpPng(path.join(stage, 'boot.ppm'), path.join(stage, 'boot.png'));
      }, () => qmp.sendKey(['n']));
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  async function capture(qmp) {
    await qmp.connect();
    console.log('Connected to QMP.');

    if (mode === 'first-boot') {
      await defaultSleep(2500);
      await qmp.sendKey(['1']);
      await defaultSleep(9000);
      await snap(qmp, 'qemu-hdd-boot-01');
      await qmp.sendKey(['n']);
      await defaultSleep(3000);
      await snap(qmp, 'qemu-hdd-boot-02');
    } else if (mode === 'reference-dir') {
      await bootToCleanPrompt(qmp);
      await snap(qmp, 'qemu-boot');
      await qmp.typeString('Dir;\n', 90);
      await defaultSleep(2500);
      await snap(qmp, 'qemu-dir');
    } else if (mode === 'capture') {
      await bootToCleanPrompt(qmp);
      await captureQuiescentSnapshot(qmp, {
        rawSnapDir,
        capDir,
        tmpDir,
        ramMb,
        suffix,
        diskPath,
        baseDiskPath,
        useReadOnlyBase,
        log: (msg) => console.log(msg),
      });
    }
    await qmp.execute('quit');
  }
  return withCaptureSocket(launch);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
