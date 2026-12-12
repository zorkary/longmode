import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TempleMachine } from '../src/core/machine.js';
import { VGA_WIDTH, VGA_HEIGHT } from '../src/core/devices/vga.js';
import { encodeRgbaToPng } from './png.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    snapshot: fs.existsSync(path.join(rootDir, 'snapshots', 'templeos-v503-256m.tosnap.gz'))
      ? path.join(rootDir, 'snapshots', 'templeos-v503-256m.tosnap.gz')
      : path.join(rootDir, 'snapshots', 'templeos-v503.tosnap.gz'),
    disk: path.join(rootDir, 'disks', 'templeos-base.raw'),
    instructions: 5_000_000,
    virtualMs: 5000,
    outPng: path.join(rootDir, 'captures', 'frame.png'),
    type: null,
    postMs: 2500,
    postInstructions: 25_000_000,
    outAfterPng: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot') opts.snapshot = argv[++i];
    else if (a === '--disk') opts.disk = argv[++i];
    else if (a === '--instructions') opts.instructions = Number(argv[++i]);
    else if (a === '--virtual-ms') opts.virtualMs = Number(argv[++i]);
    else if (a === '--out') opts.outPng = argv[++i];
    else if (a === '--type') opts.type = argv[++i];
    else if (a === '--post-ms') opts.postMs = Number(argv[++i]);
    else if (a === '--post-instructions') opts.postInstructions = Number(argv[++i]);
    else if (a === '--out-after') opts.outAfterPng = argv[++i];
  }
  return opts;
}

const opts = parseArgs(process.argv);
const bridgeLog = [];
const speakerLog = [];

const vm = new TempleMachine({
  deterministic: true,
  onBridgeMessage: (msg) => {
    bridgeLog.push(msg);
    console.log(`[BRIDGE RX] ${msg}`);
  },
  onSpeakerChange: (st) => {
    speakerLog.push(st);
  },
});

const snapBytes = fs.readFileSync(opts.snapshot);
const diskBytes = fs.readFileSync(opts.disk);

const initInfo = await vm.init(snapBytes, diskBytes);
console.log(
  `Restored ${initInfo.header.guest.os} ${initInfo.header.guest.version} ` +
  `(parse=${initInfo.parseMs.toFixed(1)}ms, restore=${initInfo.restoreMs.toFixed(1)}ms, ` +
  `RIP=${vm.cpu.getRipHex()})`,
);

const tStart = performance.now();
try {
  vm.run({
    maxInstructions: opts.instructions,
    maxVirtualNs: opts.virtualMs * 1e6,
  });

  const elapsedSec = (performance.now() - tStart) / 1000;
  const stats = vm.getStats();
  const ips = stats.instructionsExecuted / Math.max(elapsedSec, 1e-6);
  console.log(`Run 1 complete in ${elapsedSec.toFixed(2)}s (${(ips / 1e6).toFixed(2)} MIPS)`);
  console.log(JSON.stringify(stats, null, 2));

  if (opts.outPng) {
    const { rgba } = vm.renderFrame(true);
    fs.mkdirSync(path.dirname(opts.outPng), { recursive: true });
    fs.writeFileSync(opts.outPng, encodeRgbaToPng(rgba, VGA_WIDTH, VGA_HEIGHT));
    console.log(`Saved ${opts.outPng}`);
  }

  if (opts.type) {
    console.log(`Typing into guest: ${JSON.stringify(opts.type)}`);
    vm.typeStringDeterministic(opts.type);
    const t2 = performance.now();
    vm.run({
      maxInstructions: opts.postInstructions,
      maxVirtualNs: opts.postMs * 1e6,
    });
    const elapsed2 = (performance.now() - t2) / 1000;
    console.log(`Post-input run complete in ${elapsed2.toFixed(2)}s`);
    console.log(JSON.stringify(vm.getStats(), null, 2));

    if (opts.outAfterPng) {
      const { rgba } = vm.renderFrame(true);
      fs.mkdirSync(path.dirname(opts.outAfterPng), { recursive: true });
      fs.writeFileSync(opts.outAfterPng, encodeRgbaToPng(rgba, VGA_WIDTH, VGA_HEIGHT));
      console.log(`Saved ${opts.outAfterPng}`);
    }
  }
} catch (err) {
  console.error('\n=== EMULATOR STOPPED WITH DIAGNOSTIC ===');
  console.error(err.message);
  if (err.diagnostic) {
    console.error(JSON.stringify(err.diagnostic, null, 2));
  } else {
    console.error(err.stack);
  }
  console.error('VM stats at stop:', JSON.stringify(vm.getStats(), null, 2));
  process.exit(1);
}
