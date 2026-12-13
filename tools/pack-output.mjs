import fs from 'node:fs';
import path from 'node:path';

// Fail before expensive work, including for dangling links. The exclusive
// creates below are authoritative if another packer starts in the meantime.
export function requireUnused(target) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error(`Pack output already exists: ${target}. Move it aside or choose a new path.`);
  }
}

export function createPackDirectory(target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.mkdirSync(target, { mode: 0o700 });
}

export function writePackFile(target, bytes) {
  fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
}
