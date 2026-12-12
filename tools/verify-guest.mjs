import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TempleMachine } from '../src/core/machine.js';
import { VGA_WIDTH, VGA_HEIGHT } from '../src/core/devices/vga.js';
import { encodeRgbaToPng } from './png.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const outDir = process.argv[2] || path.join(rootDir, 'captures');
const snapPath = path.join(rootDir, 'snapshots', 'templeos-v503.tosnap.gz');
const diskPath = path.join(rootDir, 'disks', 'templeos-base.raw');

const snapBytes = fs.readFileSync(snapPath);
const diskBytes = fs.readFileSync(diskPath);
const baseDiskShaBefore = crypto.createHash('sha256').update(diskBytes).digest('hex');

fs.mkdirSync(outDir, { recursive: true });

function saveFrame(vm, filename) {
  const { rgba } = vm.renderFrame(true);
  const full = path.join(outDir, filename);
  fs.writeFileSync(full, encodeRgbaToPng(rgba, VGA_WIDTH, VGA_HEIGHT));
  return { full, rgba: new Uint8ClampedArray(rgba) };
}

function diffPixels(a, b) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) changed++;
  }
  return changed;
}

async function runSinglePass(passNum) {
  console.log(`\n================ PHASE 2 + PHASE 3 RUN #${passNum} ================`);
  const bridgeMessages = [];
  const vm = new TempleMachine({
    deterministic: true,
    onBridgeMessage: (msg) => {
      bridgeMessages.push(msg);
      console.log(`  [BRIDGE HOST RX] ${msg}`);
    },
  });

  const initInfo = await vm.init(snapBytes, diskBytes, { verifyHash: true });
  console.log(`Restored cleanly: parse=${initInfo.parseMs.toFixed(1)}ms restore=${initInfo.restoreMs.toFixed(1)}ms`);

  // Capture initial frame before running any instructions (for diff comparison)
  const initialRgba = new Uint8ClampedArray(vm.renderFrame(true).rgba);

  // ---- PHASE 2: Execute >= 50M genuine instructions + >= 1.1s virtual time ----
  const tP2 = performance.now();
  let p2Loops = 0;
  const seenFsBases = new Set();
  while (vm.cpu.instructionsExecuted < 52_000_000 || vm.virtualTimeNs < 1_150_000_000) {
    vm.run({ maxInstructions: 2_000_000, maxVirtualNs: 50 * 1e6 });
    seenFsBases.add((vm.cpu.fsBaseLo >>> 0).toString(16));
    p2Loops++;
    if (p2Loops > 500) break;
  }
  const p2WallSec = (performance.now() - tP2) / 1000;
  const p2Stats = vm.getStats();
  const p2Ips = p2Stats.instructionsExecuted / p2WallSec;
  const { rgba: frameP2Rgba } = saveFrame(vm, passNum === 1 ? 'frame.png' : `frame-pass${passNum}.png`);
  const p2DiffPx = diffPixels(initialRgba, frameP2Rgba);

  console.log(
    `[Phase 2] instr=${p2Stats.instructionsExecuted.toLocaleString()} ` +
    `(${(p2Ips / 1e6).toFixed(2)} MIPS), vTime=${p2Stats.virtualTimeMs.toFixed(1)}ms ` +
    `(active=${p2Stats.activeTimeMs.toFixed(1)}ms, halted=${p2Stats.haltedTimeMs.toFixed(1)}ms), ` +
    `irq0=${p2Stats.irq0Count}, vgaWrites=${p2Stats.vgaWrites}, diffPx=${p2DiffPx}, ` +
    `fsSwitches=${vm.cpu.fsBaseSwitches}, distinctTasks=${vm.cpu.seenFsBases.size}`,
  );
  if (p2Stats.instructionsExecuted < 50_000_000) throw new Error('Phase 2 failed: < 50M instructions');
  if (p2Stats.irq0Count < 1000) throw new Error('Phase 2 failed: < 1000 IRQ0 ticks');
  if (p2Stats.vgaWrites < 5000 || p2DiffPx < 100) throw new Error('Phase 2 failed: insufficient live VGA activity');
  if (vm.cpu.seenFsBases.size < 2 || vm.cpu.fsBaseSwitches < 10) {
    throw new Error('Phase 2 failed: scheduler did not switch tasks');
  }

  // ---- PHASE 3.1: Dir; via physical PS/2 scancodes ----
  vm.typeStringDeterministic('Dir;\n', { keyVirtualMs: 8, maxInstrPerKey: 1_000_000 });
  vm.run({ maxInstructions: 40_000_000, maxVirtualNs: 300 * 1e6 });
  const { rgba: frameDirRgba } = saveFrame(vm, passNum === 1 ? 'frame-after-dir.png' : `frame-after-dir-pass${passNum}.png`);
  const dirDiffPx = diffPixels(frameP2Rgba, frameDirRgba);
  const sDir = vm.getStats();
  console.log(`[Phase 3.1 Dir;] irq1=${sDir.irq1Count}, vgaWrites=${sDir.vgaWrites}, diffPx=${dirDiffPx}`);
  if (sDir.irq1Count < 10 || dirDiffPx < 1000) throw new Error('Phase 3.1 failed: Dir; did not visibly update screen');

  // ---- PHASE 3.2: Second post-snapshot command: Dir("D:/Demo/Games"); (real uncached ATA PIO disk reads!) ----
  const readsBefore = vm.disk.readCount;
  vm.typeStringDeterministic('Dir("D:/Demo/Games");\n', { keyVirtualMs: 8, maxInstrPerKey: 1_000_000 });
  vm.run({ maxInstructions: 60_000_000, maxVirtualNs: 450 * 1e6 });
  const { rgba: frameAppsRgba } = saveFrame(vm, passNum === 1 ? 'frame-after-apps.png' : `frame-after-apps-pass${passNum}.png`);
  const appsDiffPx = diffPixels(frameDirRgba, frameAppsRgba);
  const readsAfter = vm.disk.readCount;
  console.log(`[Phase 3.2 Dir("D:/Demo/Games");] diskReads=${readsBefore} -> ${readsAfter} (+${readsAfter - readsBefore}), diffPx=${appsDiffPx}`);
  if (readsAfter <= readsBefore) throw new Error('Phase 3.2 failed: expected real ATA PIO disk reads for D:/Demo/Games');
  if (appsDiffPx < 1000) throw new Error('Phase 3.2 failed: D:/Demo/Games listing did not update screen');

  // ---- PHASE 3.3: PS/2 Mouse movement (IRQ12, 4-byte IntelliMouse packets) ----
  const irq12Before = vm.pic.irqCounts[12];
  for (let step = 0; step < 5; step++) {
    vm.mouseMove(18, -12, 0);
    vm.run({ maxInstructions: 6_000_000, maxVirtualNs: 40 * 1e6 });
  }
  const { rgba: frameMouseRgba } = saveFrame(vm, passNum === 1 ? 'frame-after-mouse.png' : `frame-after-mouse-pass${passNum}.png`);
  const mouseDiffPx = diffPixels(frameAppsRgba, frameMouseRgba);
  const irq12After = vm.pic.irqCounts[12];
  console.log(`[Phase 3.3 Mouse] irq12=${irq12Before} -> ${irq12After}, diffPx=${mouseDiffPx}`);
  if (irq12After <= irq12Before || mouseDiffPx === 0) throw new Error('Phase 3.3 failed: mouse movement did not take effect');

  // ---- PHASE 3.4: Guest filesystem write + read-back + two-way 0xE9 bridge with fresh challenge ----
  const challenge = crypto.randomBytes(6).toString('hex');
  const synthPayload = `DEMO=ALPHA,BETA;SEQ=4;CHAL=${challenge}\n`;
  vm.pushBridgeData(synthPayload);

  // Write a real file on C:/Tmp/EMU_TEST.TXT, read it back, read 0xE9 bridge, and echo both to 0xE9!
  const testFileContent = `COW_${challenge}`;
  const holycCmd =
    `U0 T(){` +
    `FileWrite("C:/Tmp/EMU_TEST.TXT","${testFileContent}",${testFileContent.length});` +
    `U8 *rb=FileRead("C:/Tmp/EMU_TEST.TXT");` +
    `U8 bf[128];I64 i=0,c;` +
    `while(c=InU8(0xE9)){bf[i++]=c;if(c==10||i>120)break;}` +
    `U8 *p="FILE=";while(*p)OutU8(0xE9,*p++);` +
    `p=rb;while(*p)OutU8(0xE9,*p++);OutU8(0xE9,10);` +
    `p="ACK:";while(*p)OutU8(0xE9,*p++);` +
    `I64 j;for(j=0;j<i;j++)OutU8(0xE9,bf[j]);` +
    `Free(rb);}T;\n`;

  const writesBefore = vm.disk.writeCount;
  vm.typeStringDeterministic(holycCmd, { keyVirtualMs: 5, maxInstrPerKey: 600_000 });
  vm.run({ maxInstructions: 80_000_000, maxVirtualNs: 600 * 1e6 });
  saveFrame(vm, passNum === 1 ? 'frame-after-bridge.png' : `frame-after-bridge-pass${passNum}.png`);

  const writesAfter = vm.disk.writeCount;
  const dirtySectors = vm.disk.dirtySectorCount;
  console.log(
    `[Phase 3.4 Disk CoW + 0xE9 Bridge] diskWrites=${writesBefore} -> ${writesAfter}, ` +
    `dirtySectors=${dirtySectors}, bridgeMessages=${JSON.stringify(bridgeMessages)}`,
  );

  const expectedFileMsg = `FILE=${testFileContent}`;
  const expectedAckMsg = `ACK:${synthPayload.trim()}`;
  if (writesAfter <= writesBefore || dirtySectors === 0) {
    throw new Error('Phase 3.4 failed: guest FileWrite did not write to CoW disk overlay');
  }
  if (!bridgeMessages.includes(expectedFileMsg)) {
    throw new Error(`Phase 3.4 failed: expected bridge file read-back "${expectedFileMsg}", got ${JSON.stringify(bridgeMessages)}`);
  }
  if (!bridgeMessages.includes(expectedAckMsg)) {
    throw new Error(`Phase 3.4 failed: expected bridge challenge response "${expectedAckMsg}", got ${JSON.stringify(bridgeMessages)}`);
  }

  // ---- PHASE 3.5: Reset CoW overlay and verify base disk immutability + file disappears on clean restore ----
  vm.resetDiskOverlay();
  if (vm.disk.dirtySectorCount !== 0) {
    throw new Error('Phase 3.5 failed: CoW overlay not empty after resetDiskOverlay()');
  }
  const baseDiskShaAfter = crypto.createHash('sha256').update(diskBytes).digest('hex');
  if (baseDiskShaAfter !== baseDiskShaBefore) {
    throw new Error('Phase 3.5 failed: base disk bytes were mutated!');
  }

  // Restore snapshot cleanly and verify C:/Tmp/EMU_TEST.TXT does not exist on clean disk!
  bridgeMessages.length = 0;
  await vm.restoreFromLoadedSnapshot();
  vm.run({ maxInstructions: 5_000_000, maxVirtualNs: 100 * 1e6 });
  vm.typeStringDeterministic(
    `if (FileFind("C:/Tmp/EMU_TEST.TXT")) OutU8(0xE9,'1'); else OutU8(0xE9,'0'); OutU8(0xE9,10);\n`,
    { keyVirtualMs: 5, maxInstrPerKey: 600_000 },
  );
  vm.run({ maxInstructions: 40_000_000, maxVirtualNs: 400 * 1e6 });
  console.log(`[Phase 3.5 Clean Reset Check] FileFind("C:/Tmp/EMU_TEST.TXT") -> ${JSON.stringify(bridgeMessages)}`);
  if (!bridgeMessages.includes('0')) {
    throw new Error(`Phase 3.5 failed: expected "0" (file absent after CoW reset), got ${JSON.stringify(bridgeMessages)}`);
  }

  vm.dispose();
  return {
    passNum,
    challenge,
    p2Stats,
    p2Ips,
    diskReadsDelta: readsAfter - readsBefore,
    diskWritesDelta: writesAfter - writesBefore,
    dirtySectors,
    irq12Delta: irq12After - irq12Before,
    mouseDiffPx,
  };
}

const r1 = await runSinglePass(1);
const r2 = await runSinglePass(2);

console.log('\n================ ALL PHASE 2 & PHASE 3 PROOFS PASSED (2x CLEAN REPEATS) ================');
console.log(JSON.stringify({ run1: r1, run2: r2 }, null, 2));
