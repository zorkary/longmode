import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createPackDirectory, requireUnused, writePackFile } from '../tools/pack-output.mjs';

const packer = fileURLToPath(new URL('../tools/pack-disk-chunks.mjs', import.meta.url));
const size = 128 * 1024;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'longmode-pack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const disk = path.join(dir, 'input.raw');
  const bytes = Buffer.alloc(2 * size);
  bytes[0] = 7;
  fs.writeFileSync(disk, bytes);
  const run = out => spawnSync(process.execPath, [packer, disk, out], { encoding: 'utf8' });
  return { dir, disk, bytes, run };
}

test('disk packer creates a new pack, omits zero chunks and refuses to replace it', t => {
  const { dir, bytes, run } = fixture(t);
  const dest = path.join(dir, 'new', 'chunks');
  const result = run(dest);
  assert.equal(result.status, 0, result.stderr);
  const file = path.join(dest, 'manifest.json');
  const manifest = fs.readFileSync(file, 'utf8');
  const { chunks } = JSON.parse(manifest);
  assert.equal(chunks.length, 2);
  assert.deepEqual(gunzipSync(fs.readFileSync(path.join(dest, chunks[0].file))), bytes.subarray(0, size));
  assert.equal(chunks[1].zero, true);
  assert.notEqual(run(dest).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), manifest);
});

test('an existing directory, the input disk and links are never pack destinations', t => {
  const { dir, disk, bytes, run } = fixture(t);
  const folder = path.join(dir, 'existing');
  fs.mkdirSync(folder);
  const personal = path.join(folder, 'keep.txt');
  fs.writeFileSync(personal, 'preserve');
  const link = path.join(dir, 'link');
  const dangling = path.join(dir, 'dangling');
  fs.symlinkSync(folder, link, 'dir');
  fs.symlinkSync(path.join(dir, 'missing'), dangling, 'dir');
  for (const target of [folder, disk, link, dangling]) {
    const result = run(target);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Pack output already exists/);
  }
  assert.equal(fs.readFileSync(personal, 'utf8'), 'preserve');
  assert.deepEqual(fs.readdirSync(folder), ['keep.txt']);
  assert.deepEqual(fs.readFileSync(disk), bytes);
  assert.equal(fs.readlinkSync(link), folder);
  assert.ok(fs.lstatSync(dangling).isSymbolicLink());
});

test('both packers reject outputs created after the initial check', t => {
  const { dir } = fixture(t);
  const out = path.join(dir, 'ram-pages');
  const file = path.join(dir, 'paged.tosnap.gz');
  requireUnused(out);
  requireUnused(file);
  fs.mkdirSync(out);
  fs.writeFileSync(file, 'preserve');
  assert.throws(() => createPackDirectory(out), { code: 'EEXIST' });
  assert.throws(() => writePackFile(file, 'new'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserve');
});

test('invalid input creates no output directory', t => {
  const { dir, disk, run } = fixture(t);
  const out = path.join(dir, 'chunks');
  for (const length of [0, size - 1]) {
    fs.truncateSync(disk, length);
    assert.notEqual(run(out).status, 0);
    assert.equal(fs.existsSync(out), false);
  }
});
