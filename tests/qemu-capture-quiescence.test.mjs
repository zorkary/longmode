import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { QmpClient } from '../tools/qmp.mjs';
import {
  captureArgs,
  waitForShell,
  runCli,
  withCaptureSocket,
  parseIrq14,
  parseHltState,
  parsePicState,
  waitForQuiescentPrompt,
  captureQuiescentSnapshot,
} from '../tools/qemu-capture.mjs';

// Synthetic 8x8 masks, not guest glyphs. The tour question stays in scrollback.
function bootFrame(question, prompt = '') {
  const rgba = Buffer.alloc(640 * 480 * 4);
  for (const [row, text] of [[8, 'Directory of C:/Home'], [32, question], [34, prompt]]) {
    for (let x = 0; x < text.length; x++) {
      if (text[x] === ' ') continue;
      for (let bit = 0; bit < 7; bit++) {
        if (text.charCodeAt(x) & (1 << bit)) rgba[((8 * row + 1) * 640 + 8 * (x + 1) + bit) * 4] = 255;
      }
    }
  }
  return { width: 640, height: 480, rgba };
}

test('slow boot waits for the tour and accepts only a stable shell, without typing twice', async () => {
  const text = 'Take Tour(y or n)?';
  const booting = bootFrame('');
  const tour = bootFrame(text);
  const ready = bootFrame(text, 'C:/Home>');
  const frames = [booting, tour, booting, tour, tour, tour, tour, ready, booting, ready, ready];
  let sent = 0;
  await waitForShell(() => frames.shift(), () => {
    assert.equal(frames.length, 6);
    sent++;
  }, frames.length);
  assert.equal(sent, 1);
  assert.equal(frames.length, 0);
  await waitForShell(() => ready, () => assert.fail('must not type into an open shell'), 2);
});

test('idle at a question, an incomplete prompt or a wrong directory cannot pass capture', async () => {
  for (const prompt of ['', 'C:/Home', 'C:/Work>']) {
    const frame = bootFrame('Take Tour(y or n)?', prompt);
    let sent = 0;
    await assert.rejects(waitForShell(() => frame, () => { sent++; }, 4), /waiting for the TempleOS shell/);
    assert.equal(sent, 1);
  }
});

const IDLE_REGS = 'CPU#0\nRIP=000000000000cc3a RFL=00000246 [---Z-P-] CPL=0 II=0 A20=1 SMM=0 HLT=1\n';
const ACTIVE_REGS = 'CPU#0\nRIP=000000000000cc38 RFL=00000246 [---Z-P-] CPL=0 II=0 A20=1 SMM=0 HLT=0\n';
// Matches authentic QEMU output where pic1 bit 6 (IRQ14) is latched in IRR but masked by IMR=0xef.
const IDLE_PIC = [
  'ioapic0: ver=0x20 id=0x00 sel=0x00',
  'pic1: irr=40 imr=ef isr=00 hprio=0 irq_base=28 rr_sel=0 elcr=0c fnm=0',
  'pic0: irr=00 imr=f8 isr=00 hprio=0 irq_base=20 rr_sel=0 elcr=00 fnm=0',
].join('\n');

function makeIrqOutput(irq14Count) {
  return [
    'IRQ statistics for ioapic:',
    ' 0: 10454',
    ' 1: 7',
    ` 14: ${irq14Count}`,
    'IRQ statistics for isa-i8259:',
    ' 0: 10454',
    ' 1: 7',
    ` 14: ${irq14Count}`,
  ].join('\n');
}

function createFakeClock() {
  let nowMs = 1_000_000;
  return {
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
  };
}

function createSimulatedQmp(handlers) {
  const log = [];
  let stopped = false;
  return {
    log,
    isStopped: () => stopped,
    async execute(command, args) {
      log.push({ kind: 'execute', command, args });
      if (command === 'stop') stopped = true;
      if (command === 'cont') stopped = false;
      if (handlers.execute) return handlers.execute(command, args, { stopped, log });
      if (command === 'pmemsave' && args?.filename) {
        fs.writeFileSync(args.filename, Buffer.alloc(16, 0xaa));
      }
      return {};
    },
    async hmp(commandLine) {
      log.push({ kind: 'hmp', commandLine, stopped });
      if (!handlers.hmp) throw new Error(`Unexpected HMP command: ${commandLine}`);
      return handlers.hmp(commandLine, { stopped, log });
    },
    async screendumpPng(_ppmPath, pngPath) {
      log.push({ kind: 'screendumpPng', pngPath, stopped });
      fs.writeFileSync(pngPath, Buffer.from('NEW_PNG_BYTES'));
      return { width: 640, height: 480 };
    },
  };
}

function createExistingSnapshotFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'longmode-qcap-'));
  const tmpDir = path.join(dir, 'tmp');
  const rawSnapDir = path.join(tmpDir, 'raw-snapshot');
  const capDir = path.join(dir, 'captures');
  const disksDir = path.join(dir, 'disks');
  fs.mkdirSync(rawSnapDir, { recursive: true });
  fs.mkdirSync(capDir, { recursive: true });
  fs.mkdirSync(disksDir, { recursive: true });

  const oldRegs = 'SENTINEL_OLD_REGISTERS';
  const oldRam = Buffer.from('SENTINEL_OLD_RAM');
  const oldPng = Buffer.from('SENTINEL_OLD_PNG');
  const oldBaseDisk = Buffer.from('SENTINEL_OLD_BASE_DISK');
  const liveDisk = Buffer.from('NEW_LIVE_DISK_CONTENT');

  fs.writeFileSync(path.join(rawSnapDir, 'registers.txt'), oldRegs, 'utf8');
  fs.writeFileSync(path.join(rawSnapDir, 'ram.bin'), oldRam);
  fs.writeFileSync(path.join(capDir, 'qemu-snapshot.png'), oldPng);
  fs.writeFileSync(path.join(disksDir, 'templeos-base.raw'), oldBaseDisk);
  fs.writeFileSync(path.join(disksDir, 'templeos.raw'), liveDisk);

  return {
    dir,
    tmpDir,
    rawSnapDir,
    capDir,
    diskPath: path.join(disksDir, 'templeos.raw'),
    baseDiskPath: path.join(disksDir, 'templeos-base.raw'),
    assertOriginalUntouched() {
      assert.equal(fs.readFileSync(path.join(rawSnapDir, 'registers.txt'), 'utf8'), oldRegs);
      assert.deepEqual(fs.readFileSync(path.join(rawSnapDir, 'ram.bin')), oldRam);
      assert.deepEqual(fs.readFileSync(path.join(capDir, 'qemu-snapshot.png')), oldPng);
      assert.deepEqual(fs.readFileSync(path.join(disksDir, 'templeos-base.raw')), oldBaseDisk);
      const stagingLeftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('staging'));
      assert.deepEqual(stagingLeftovers, [], 'failed capture must clean up any staging files');
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('overlapping runs clean up only their own private QMP paths', async () => {
  const outer = await withCaptureSocket(async (first) => {
    assert.equal(fs.statSync(path.dirname(first)).mode & 0o077, 0);
    fs.writeFileSync(first, 'first');
    await assert.rejects(withCaptureSocket(async (second) => {
      assert.notEqual(first, second);
      fs.writeFileSync(second, 'second');
      throw new Error('launch failed');
    }), /launch failed/);
    assert.equal(fs.readFileSync(first, 'utf8'), 'first');
    return first;
  });
  assert.equal(fs.existsSync(path.dirname(outer)), false);
});

test('QEMU option paths double commas for both disk modes and QMP', () => {
  for (const base of [true, false]) {
    const args = captureArgs('a,b,c.raw', base, 'x,y/qmp', 256);
    const drive = args[args.indexOf('-drive') + 1];
    assert.ok(drive.startsWith('file=a,,b,,c.raw,format=raw,'));
    assert.equal(drive.includes('snapshot=on'), base);
    assert.equal(args[args.indexOf('-qmp') + 1], 'unix:x,,y/qmp,server,nowait');
  }
});

test('capture rejects oversized RAM and linked outputs before launch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(runCli(['capture', '--ram-mb', '513'], root), /Invalid --ram-mb/);
  await assert.rejects(captureQuiescentSnapshot(null, { ramMb: 513 }), /RAM size/);
  assert.deepEqual(fs.readdirSync(root), []);
  fs.symlinkSync('.', path.join(root, 'captures'), 'dir');
  for (const size of ['256', '512']) {
    await assert.rejects(runCli(['capture', '--ram-mb', size], root), /Invalid output directory/);
  }
});

test('silent greeting, malformed data and lost replies terminate QMP waits', async (t) => {
  let socket;
  let connect = false;
  t.mock.method(net, 'createConnection', () => {
    socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.destroy = () => {};
    socket.write = () => {};
    if (connect) queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  await assert.rejects(new QmpClient('synthetic').connect(10), /Timed out/);
  connect = true;
  await assert.rejects(new QmpClient('synthetic').connect(10), /Timed out/);
  for (const event of ['close', 'error', 'data']) {
    const client = new QmpClient('synthetic');
    await client._connectOnce();
    const reply = client.execute('stop');
    socket.emit(event, event === 'data' ? 'invalid\n' : new Error('lost'));
    await assert.rejects(reply, event === 'data' ? SyntaxError : /closed|lost/);
    assert.equal(client.waiters.length, 0);
  }
  const client = new QmpClient('synthetic');
  await client._connectOnce();
  await assert.rejects(client._nextMessage(10), /Timed out/);
  await assert.rejects(client.execute('stop'), /Timed out/);
});

test('strict telemetry parsers reject missing or malformed IRQ14, HLT, and PIC fields', () => {
  assert.throws(() => parseIrq14('IRQ statistics for ioapic:\n 0: 100\n'), /missing IRQ14/i);
  assert.throws(() => parseIrq14(' 14: nope\n'), /unparseable IRQ14/i);
  assert.throws(() => parseIrq14(''), /empty or missing/i);
  assert.equal(parseIrq14(makeIrqOutput(5832)), 5832);

  assert.throws(() => parseHltState('CPU#0\nRIP=000000000000cc3a\n'), /missing HLT/i);
  assert.throws(() => parseHltState('HLT=yes\n'), /unparseable HLT/i);
  assert.equal(parseHltState(IDLE_REGS), true);
  assert.equal(parseHltState(ACTIVE_REGS), false);

  assert.throws(() => parsePicState('pic0: irr=00 imr=f8 isr=00\n'), /missing pic1/i);
  assert.throws(() => parsePicState('pic0: irr=00\npic1: irr=00 isr=00\n'), /pic0 isr/i);
  assert.throws(() => parsePicState('pic0: irr=zz imr=f8 isr=00\npic1: irr=40 imr=ef isr=00\n'), /unparseable pic0 irr/i);
  assert.throws(() => parsePicState('pic0: irr=00 imr=gg isr=00\npic1: irr=40 imr=ef isr=00\n'), /unparseable pic0 imr/i);
  const idle = parsePicState(IDLE_PIC);
  assert.equal(idle.bothIdle, true);
  const busyIsr = parsePicState('pic1: irr=40 imr=ef isr=00\npic0: irr=00 imr=f8 isr=01\n');
  assert.equal(busyIsr.bothIdle, false);
  const pendingUnmasked = parsePicState('pic1: irr=40 imr=ef isr=00\npic0: irr=01 imr=f8 isr=00\n');
  assert.equal(pendingUnmasked.bothIdle, false);
});

test('failure 1: missing IRQ14 telemetry fails closed and never replaces an existing snapshot', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  const qmp = createSimulatedQmp({
    hmp(cmd) {
      if (cmd === 'info irq') return 'IRQ statistics for ioapic:\n 0: 10454\n 1: 7\n';
      throw new Error(`Unexpected HMP call after missing IRQ14: ${cmd}`);
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxWaitMs: 6000 },
        sleep: clock.sleep,
      }),
      /missing IRQ14/i
    );
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});

test('failure 2: continuously rising IRQ14 fails closed on timeout and preserves existing snapshot', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  let irq14 = 5800;
  const qmp = createSimulatedQmp({
    hmp(cmd) {
      if (cmd === 'info irq') return makeIrqOutput(++irq14);
      throw new Error(`Unexpected HMP call while disk never quieted: ${cmd}`);
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxWaitMs: 6000, quietWindowMs: 1500, pollIntervalMs: 750 },
        sleep: clock.sleep,
      }),
      /disk IRQ14 did not remain quiet for 1500 ms/i
    );
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});

test('failure 3: HLT never set fails closed after exhausting stop attempts and preserves existing snapshot', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  const qmp = createSimulatedQmp({
    hmp(cmd) {
      if (cmd === 'info irq') return makeIrqOutput(5832);
      if (cmd === 'info registers -a') return ACTIVE_REGS;
      if (cmd === 'info pic') return IDLE_PIC;
      return '';
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxStopAttempts: 4 },
        sleep: clock.sleep,
      }),
      /HLT=1 was never observed/i
    );
    const stopCount = qmp.log.filter((e) => e.kind === 'execute' && e.command === 'stop').length;
    assert.equal(stopCount, 4);
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});

test('failure 4: busy PIC (pic0 or pic1) fails closed even when HLT=1 and preserves existing snapshot', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  const busyPic = [
    'pic1: irr=40 imr=ef isr=10 hprio=0 irq_base=28 rr_sel=0 elcr=0c fnm=0',
    'pic0: irr=00 imr=f8 isr=00 hprio=0 irq_base=20 rr_sel=0 elcr=00 fnm=0',
  ].join('\n');
  const qmp = createSimulatedQmp({
    hmp(cmd) {
      if (cmd === 'info irq') return makeIrqOutput(5832);
      if (cmd === 'info registers -a') return IDLE_REGS;
      if (cmd === 'info pic') return busyPic;
      return '';
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxStopAttempts: 3 },
        sleep: clock.sleep,
      }),
      /PIC remained busy.*pic1\(isr=0x10/i
    );
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});

test('failure 5: late resumed disk activity after quiet window fails closed on post-stop IRQ14 recheck', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  let irqCalls = 0;
  const qmp = createSimulatedQmp({
    hmp(cmd, { stopped }) {
      if (cmd === 'info irq') {
        irqCalls++;
        // Quiet at 5832 for the full 1.5 s wait, then increments to 5833 by the stopped sample!
        return makeIrqOutput(stopped ? 5833 : 5832);
      }
      if (cmd === 'info registers -a') return IDLE_REGS;
      if (cmd === 'info pic') return IDLE_PIC;
      return '';
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxStopAttempts: 5 },
        sleep: clock.sleep,
      }),
      /late disk activity resumed.*quiet IRQ14=5832.*stopped IRQ14=5833/i
    );
    assert.equal(irqCalls, 4, '3 quiet-window samples + 1 post-stop recheck');
    fx.assertOriginalUntouched();

    // Also verify late disk activity resuming between retry attempt 1 (HLT=0) and attempt 2 (HLT=1)
    let stopCount = 0;
    const clock2 = createFakeClock();
    const qmp2 = createSimulatedQmp({
      execute(command) { if (command === 'stop') stopCount++; return {}; },
      hmp(cmd, { stopped }) {
        if (cmd === 'info irq') return makeIrqOutput(stopped && stopCount >= 2 ? 5834 : 5832);
        if (cmd === 'info registers -a') return stopCount === 1 ? ACTIVE_REGS : IDLE_REGS;
        if (cmd === 'info pic') return IDLE_PIC;
        return '';
      },
    });
    await assert.rejects(
      () => waitForQuiescentPrompt(qmp2, { now: clock2.now, sleep: clock2.sleep, maxStopAttempts: 4 }),
      /late disk activity resumed.*quiet IRQ14=5832.*stopped IRQ14=5834/i
    );
  } finally {
    fx.cleanup();
  }
});

test('success: waits for 1.5 s quiet IRQ14, retries until HLT=1 + both PICs idle at same stopped sample, and atomically writes snapshot', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  const quietSequence = [5830, 5832, 5832, 5832];
  let quietIdx = 0;
  let stopAttempt = 0;

  const qmp = createSimulatedQmp({
    execute(command, args) {
      if (command === 'stop') stopAttempt++;
      if (command === 'pmemsave') {
        fs.writeFileSync(args.filename, Buffer.from('NEW_RAM_DUMP'));
      }
      return {};
    },
    hmp(cmd, { stopped }) {
      if (cmd === 'info irq') {
        if (!stopped) {
          const val = quietSequence[Math.min(quietIdx++, quietSequence.length - 1)];
          return makeIrqOutput(val);
        }
        return makeIrqOutput(5832);
      }
      if (cmd === 'info registers -a') {
        // Attempt 1: HLT=0 (running). Attempt 2: HLT=1 but PIC busy. Attempt 3: HLT=1 + both PICs idle!
        return stopAttempt === 1 ? ACTIVE_REGS : IDLE_REGS;
      }
      if (cmd === 'info pic') {
        if (stopAttempt === 2) {
          return 'pic1: irr=40 imr=ef isr=00\npic0: irr=00 imr=f8 isr=01\n';
        }
        return IDLE_PIC;
      }
      return `mock:${cmd}`;
    },
  });

  try {
    const res = await captureQuiescentSnapshot(qmp, {
      rawSnapDir: fx.rawSnapDir,
      capDir: fx.capDir,
      tmpDir: fx.tmpDir,
      ramMb: 1,
      suffix: '',
      diskPath: fx.diskPath,
      baseDiskPath: fx.baseDiskPath,
      quiescenceOptions: { now: clock.now, quietWindowMs: 1500, pollIntervalMs: 750, maxStopAttempts: 5 },
      sleep: clock.sleep,
      postSampleDelayMs: 2000,
    });

    assert.equal(res.quiescence.irq14, 5832);
    assert.equal(res.quiescence.halted, true);
    assert.equal(res.quiescence.pic.bothIdle, true);
    assert.equal(res.quiescence.attempts, 3);

    // Verify snapshot was atomically replaced with new artifacts
    assert.equal(fs.statSync(fx.rawSnapDir).mode & 0o077, 0);
    assert.equal(fs.statSync(fx.baseDiskPath).mode & 0o077, 0);
    assert.equal(fs.statSync(res.screenshot).mode & 0o077, 0);
    assert.equal(fs.readFileSync(path.join(fx.rawSnapDir, 'registers.txt'), 'utf8'), IDLE_REGS);
    assert.equal(fs.readFileSync(path.join(fx.rawSnapDir, 'pic.txt'), 'utf8'), IDLE_PIC);
    assert.equal(fs.readFileSync(path.join(fx.rawSnapDir, 'irq.txt'), 'utf8'), makeIrqOutput(5832));
    assert.deepEqual(fs.readFileSync(path.join(fx.rawSnapDir, 'ram.bin')), Buffer.from('NEW_RAM_DUMP'));
    assert.deepEqual(fs.readFileSync(path.join(fx.capDir, 'qemu-snapshot.png')), Buffer.from('NEW_PNG_BYTES'));
    assert.deepEqual(fs.readFileSync(fx.baseDiskPath), Buffer.from('NEW_LIVE_DISK_CONTENT'));
    assert.equal(fs.readFileSync(path.join(fx.rawSnapDir, 'irq-plus-2s.txt'), 'utf8'), makeIrqOutput(5832));
  } finally {
    fx.cleanup();
  }
});

test('non-coincident HLT=1 and idle PIC across different stopped samples fails closed', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  let stopAttempt = 0;
  const qmp = createSimulatedQmp({
    execute(command) {
      if (command === 'stop') stopAttempt++;
      return {};
    },
    hmp(cmd) {
      if (cmd === 'info irq') return makeIrqOutput(5832);
      // Odd attempts: HLT=0, PIC idle; Even attempts: HLT=1, PIC busy. Never both on same sample!
      if (cmd === 'info registers -a') return (stopAttempt % 2 === 1) ? ACTIVE_REGS : IDLE_REGS;
      if (cmd === 'info pic') {
        return (stopAttempt % 2 === 1)
          ? IDLE_PIC
          : 'pic1: irr=40 imr=ef isr=00\npic0: irr=00 imr=f8 isr=01\n';
      }
      return '';
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now, maxStopAttempts: 4 },
        sleep: clock.sleep,
      }),
      /never observed at the same stopped sample/i
    );
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});

test('mid-capture error leaves existing snapshot completely untouched', async () => {
  const fx = createExistingSnapshotFixture();
  const clock = createFakeClock();
  const qmp = createSimulatedQmp({
    execute(command) {
      if (command === 'pmemsave') throw new Error('Simulated pmemsave disk full error');
      return {};
    },
    hmp(cmd) {
      if (cmd === 'info irq') return makeIrqOutput(5832);
      if (cmd === 'info registers -a') return IDLE_REGS;
      if (cmd === 'info pic') return IDLE_PIC;
      return `mock:${cmd}`;
    },
  });

  try {
    await assert.rejects(
      () => captureQuiescentSnapshot(qmp, {
        rawSnapDir: fx.rawSnapDir,
        capDir: fx.capDir,
        tmpDir: fx.tmpDir,
        ramMb: 1,
        suffix: '',
        diskPath: fx.diskPath,
        baseDiskPath: fx.baseDiskPath,
        quiescenceOptions: { now: clock.now },
        sleep: clock.sleep,
      }),
      /Simulated pmemsave disk full error/
    );
    fx.assertOriginalUntouched();
  } finally {
    fx.cleanup();
  }
});
