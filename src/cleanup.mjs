import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { metadata, namePattern, positive, storageRoot } from './artifact.mjs';

const [, , rootArg, flag] = process.argv;
if (!rootArg || (flag && flag !== '--apply')) throw Error('Usage: node src/cleanup.mjs ABSOLUTE_ROOT [--apply]');
const root = await storageRoot(rootArg);
async function walk(parent, depth) {
  for (const item of await readdir(parent, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const path = join(parent, item.name);
    if (depth < 3) {
      if (positive.test(item.name)) await walk(path, depth + 1);
    } else if (namePattern.test(item.name)) {
      try {
        if ((await metadata(path)).expiresAt > Date.now()) continue;
        console.log(flag ? 'Removing' : 'Expired', path);
        if (flag) await rm(path, { recursive: true });
      } catch (e) { console.error('Skipped', path, e.message); process.exitCode = 1; }
    }
  }
}
await walk(root, 0);
