import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { QmpClient } from './qmp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function replaceDirectoryAtomically(stageDir, targetDir) {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`;
  const hadExisting = fs.existsSync(targetDir);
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

  // Fail closed BEFORE creating or modifying any snapshot artifact on disk.
  const quiescence = await waitForQuiescentPrompt(qmp, { ...quiescenceOptions, sleep });
  log(
    `Guest paused at quiescent prompt via QMP stop ` +
    `(attempts=${quiescence.attempts}, IRQ14=${quiescence.irq14}, HLT=1, pic0/pic1 idle).`
  );

  const stageTag = `.staging-${process.pid}-${Date.now()}`;
  const stageDir = path.join(tmpDir, `raw-snapshot${suffix}${stageTag}`);
  const stagePpm = path.join(stageDir, `qemu-snapshot${suffix}.ppm`);
  const stagePng = path.join(stageDir, `qemu-snapshot${suffix}.png`);
  const stageBaseDisk = useReadOnlyBase ? null : `${baseDiskPath}${stageTag}`;
  fs.mkdirSync(stageDir, { recursive: true });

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

    if (!useReadOnlyBase && stageBaseDisk) {
      fs.mkdirSync(path.dirname(baseDiskPath), { recursive: true });
      fs.copyFileSync(diskPath, stageBaseDisk);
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

    // Commit all staged artifacts atomically now that capture completed cleanly.
    fs.mkdirSync(capDir, { recursive: true });
    const finalPng = path.join(capDir, `qemu-snapshot${suffix}.png`);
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
    if (stageBaseDisk && fs.existsSync(stageBaseDisk)) {
      fs.rmSync(stageBaseDisk, { force: true });
    }
  }
}

async function runCli() {
  const diskPath = path.join(rootDir, 'disks', 'templeos.raw');
  const baseDiskPath = path.join(rootDir, 'disks', 'templeos-base.raw');
  const tmpDir = path.join(rootDir, 'tmp');
  const sockPath = path.join(tmpDir, 'capture-qmp.sock');
  const capDir = path.join(rootDir, 'captures');
  const mode = process.argv[2] || 'first-boot';
  const ramArgIdx = process.argv.indexOf('--ram-mb');
  const ramMb = ramArgIdx >= 0 ? Number(process.argv[ramArgIdx + 1]) : 512;
  if (!Number.isInteger(ramMb) || ramMb < 64 || ramMb > 2048) {
    throw new Error(`Invalid --ram-mb value: ${ramMb}`);
  }
  const suffix = ramMb === 512 ? '' : `-${ramMb}m`;
  const rawSnapDir = path.join(tmpDir, `raw-snapshot${suffix}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

  // When capturing an alternate RAM size (e.g. 256 MiB), boot directly from the immutable
  // templeos-base.raw with snapshot=on so the pinned base disk is never modified.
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
    fs.mkdirSync(capDir, { recursive: true });
    const ppm = path.join(tmpDir, `${pngName}.ppm`);
    const png = path.join(capDir, `${pngName}.png`);
    const res = await qmp.screendumpPng(ppm, png);
    if (fs.existsSync(ppm)) fs.unlinkSync(ppm);
    console.log(`Captured ${png} (${res.width}x${res.height})`);
    return res;
  }

  async function bootToCleanPrompt(qmp) {
    await defaultSleep(2500);
    await qmp.sendKey(['1']); // Drive C from TempleOS Boot Loader
    await defaultSleep(8000); // Boot kernel, Adam, AutoComplete, and Tip of the Day
    await qmp.sendKey(['n']); // Answer "Take Tour(y or n)?" -> NO
    await defaultSleep(2500); // Allow Tour dismissal before checking disk quiescence
  }

  let qmp = null;
  try {
    qmp = new QmpClient(sockPath);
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
      await qmp.execute('quit');
    } else if (mode === 'reference-dir') {
      await bootToCleanPrompt(qmp);
      await snap(qmp, 'qemu-boot');
      await qmp.typeString('Dir;\n', 90);
      await defaultSleep(2500);
      await snap(qmp, 'qemu-dir');
      await qmp.execute('quit');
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
      await qmp.execute('quit');
    } else {
      throw new Error(`Unknown capture mode: ${mode}`);
    }
  } finally {
    if (qmp) {
      try { qmp.close(); } catch {}
    }
    await defaultSleep(500);
    if (!qemu.killed) qemu.kill('SIGTERM');
    if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
