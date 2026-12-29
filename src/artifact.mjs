import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const positive = /^[1-9][0-9]{0,19}$/;
export const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const day = 86400000;
const input = key => process.env[`INPUT_${key.toUpperCase()}`]?.trim() || '';
function check(ok, message) { if (!ok) throw new Error(message); }
function id(value) {
  check(positive.test(value), 'Invalid repository, run or attempt ID');
  return value;
}
async function stat(path) {
  try { return await lstat(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}
// Do not follow a symlink in any storage or destination path component.
async function directory(path, create = false) {
  let parent = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    parent = join(parent, part);
    if (create) {
      try { await mkdir(parent, { mode: 0o700 }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    check((await stat(parent))?.isDirectory(), `Missing or unsafe directory: ${parent}`);
  }
}
export async function storageRoot(value) {
  check(process.platform !== 'win32' && value?.startsWith('/') && resolve(value) !== '/', 'Use an absolute POSIX storage directory other than /');
  const root = resolve(value);
  await directory(root);
  return root;
}
async function hashFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally { await file.close(); }
}
// Walk actual files, never paths supplied by metadata. Hash the copied bytes.
async function transfer(source, dest, hidden) {
  const inventory = createHash('sha256');
  let count = 0, size = 0;
  async function visit(path, relative) {
    const info = await lstat(path);
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) {
        if (hidden || !entry.startsWith('.')) await visit(join(path, entry), join(relative, entry));
      }
      return;
    }
    check(info.isFile(), 'Symlinks and special files are not supported');
    const target = join(dest, relative);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(path, target, constants.COPYFILE_EXCL);
    const mode = info.mode & 0o111 ? 0o700 : 0o600;
    await chmod(target, mode);
    const bytes = (await lstat(target)).size;
    inventory.update(JSON.stringify([relative, bytes, mode, await hashFile(target)]) + '\n');
    count++; size += bytes;
  }
  await directory(dirname(source));
  const folder = (await lstat(source)).isDirectory();
  if (folder || hidden || !basename(source).startsWith('.')) await visit(source, folder ? '' : basename(source));
  return { digest: inventory.digest('hex'), count, size };
}
async function publish(dest, populate) {
  await directory(dirname(dest), true);
  check(!await stat(dest), 'Destination already exists; refusing to overwrite');
  const tmp = await mkdtemp(join(dirname(dest), '.staging-'));
  try {
    const result = await populate(tmp);
    if (result) await rename(tmp, dest);
    return result;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
export async function metadata(dir) {
  const file = join(dir, 'metadata.json');
  check((await lstat(file)).isFile(), 'Invalid metadata file');
  const m = JSON.parse(await readFile(file, 'utf8'));
  check(m.format === 1 && Number.isSafeInteger(m.expiresAt) && m.count > 0, 'Invalid artifact metadata');
  return m;
}
async function upload({ base, attempt, name, path }) {
  const days = input('retention-days') || '7';
  const hidden = input('include-hidden-files') || 'false';
  const policy = input('if-no-files-found') || 'error';
  check(positive.test(days) && Number(days) <= 90, 'Invalid retention-days');
  check(['true','false'].includes(hidden) && ['error','warn','ignore'].includes(policy), 'Invalid upload option');
  return publish(join(base, attempt, name), async tmp => {
    const files = join(tmp, 'files');
    const result = await stat(path) && await transfer(path, files, hidden === 'true');
    if (!result?.count) {
      check(policy !== 'error', 'No files found');
      if (policy === 'warn') console.log('::warning::No files found');
      return;
    }
    const data = { format: 1, ...result, expiresAt: Date.now() + Number(days) * day, sha: process.env.GITHUB_SHA };
    await writeFile(join(tmp, 'metadata.json'), JSON.stringify(data), { mode: 0o600 });
    return { ...result, attempt, path: join(base, attempt, name, 'files') };
  });
}
async function download({ base, attempt, name, path, otherRun }) {
  const expected = input('expected-digest');
  check((!otherRun && !expected) || /^[a-f0-9]{64}$/.test(expected), 'Expected SHA-256 required for cross-run downloads');
  await directory(base);
  const exact = input('run-attempt');
  const candidates = exact ? [id(exact)] : (await readdir(base)).filter(x => positive.test(x)).sort((a,b) => Number(b) - Number(a));
  for (const candidate of candidates) {
    if (!otherRun && BigInt(candidate) > BigInt(attempt)) continue;
    const folder = join(base, candidate);
    await directory(folder);
    const dir = join(folder, name);
    const info = await stat(dir);
    if (!info) continue;
    check(info.isDirectory(), 'Invalid artifact directory');
    const data = await metadata(dir);
    check(data.expiresAt > Date.now(), 'Artifact expired');
    check(!expected || data.digest === expected, 'Unexpected artifact digest');
    const files = join(dir, 'files');
    await directory(files);
    return publish(path, async tmp => {
      const result = await transfer(files, tmp, true);
      check(result.digest === data.digest && result.count === data.count && result.size === data.size, 'Artifact integrity check failed');
      return { ...result, attempt: candidate, path };
    });
  }
  throw new Error('Artifact not found');
}
export async function main(operation) {
  try {
    const root = await storageRoot(input('storage-root') || '/var/lib/mostorm/artifacts');
    const repo = id(process.env.GITHUB_REPOSITORY_ID);
    const current = id(process.env.GITHUB_RUN_ID);
    const run = operation === 'upload' ? current : id(input('run-id') || current);
    const name = input('name');
    check(namePattern.test(name) && input('path'), 'Invalid artifact name or path');
    const path = resolve(input('path'));
    check(!/[\r\n]/.test(path + root) && path !== '/' && path !== root &&
      !path.startsWith(root + '/') && !root.startsWith(path + '/'), 'Unsafe path or storage overlap');
    const args = { base: join(root, repo, run), attempt: id(process.env.GITHUB_RUN_ATTEMPT), name, path, otherRun: run !== current };
    const result = await (operation === 'upload' ? upload : download)(args);
    if (!result) return;
    const key = [repo, run, result.attempt, name].join('/');
    await appendFile(process.env.GITHUB_OUTPUT, `artifact-id=${key}\nartifact-path=${result.path}\nartifact-digest=${result.digest}\nartifact-size=${result.size}\nrun-attempt=${result.attempt}\n`);
    console.log(`${operation}: ${key} (${result.count} files, ${result.size} bytes, SHA256 ${result.digest})`);
  } catch (e) { console.error('Artifact action failed:', e.message.replace(/[\r\n]/g,' ')); process.exitCode = 1; }
}
