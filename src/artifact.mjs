import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, chmod, copyFile, lstat, mkdir, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, parse } from 'node:path';
import { check, directory, files, publish, stat } from './files.mjs';

export const positive = /^[1-9][0-9]{0,19}$/;
export const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const day = 86400000;
const input = (key) => process.env[`INPUT_${key.toUpperCase()}`]?.trim() || '';
function id(value) {
  check(positive.test(value), 'Invalid repository, run or attempt ID');
  return value;
}
export async function storageRoot(value) {
  check(
    process.platform !== 'win32' && value?.startsWith('/') && resolve(value) !== '/',
    'Use an absolute POSIX storage directory other than /',
  );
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
  } finally {
    await file.close();
  }
}
// Walk actual files, never paths supplied by metadata. Hash the copied bytes.
async function transfer(source, dest, hidden) {
  const inventory = createHash('sha256');
  let count = 0,
    size = 0;
  for await (const { path, relative, mode } of files(source, hidden)) {
    const target = join(dest, relative);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(path, target, constants.COPYFILE_EXCL);
    await chmod(target, mode);
    const bytes = (await lstat(target)).size;
    inventory.update(JSON.stringify([relative, bytes, mode, await hashFile(target)]) + '\n');
    count++;
    size += bytes;
  }
  return { digest: inventory.digest('hex'), count, size };
}
export async function metadata(dir) {
  const file = join(dir, 'metadata.json');
  check((await lstat(file)).isFile(), 'Invalid metadata file');
  const m = JSON.parse(await readFile(file, 'utf8'));
  check(m.format === 1 && Number.isSafeInteger(m.expiresAt) && m.count > 0, 'Invalid artifact metadata');
  return m;
}
async function upload({ base, attempt, name, path, hidden, ttl }) {
  return publish(join(base, attempt, name), async (tmp) => {
    const files = join(tmp, 'files');
    const result = (await stat(path)) && (await transfer(path, files, hidden));
    if (!result?.count) return;
    const data = { format: 1, ...result, expiresAt: Date.now() + ttl, sha: process.env.GITHUB_SHA };
    await writeFile(join(tmp, 'metadata.json'), JSON.stringify(data), { mode: 0o600 });
    return { ...result, attempt, path: join(base, attempt, name, 'files') };
  });
}
async function download({ base, attempt, name, path, otherRun, expected, exact }) {
  await directory(base);
  const candidates = exact
    ? [id(exact)]
    : (await readdir(base)).filter((x) => positive.test(x)).sort((a, b) => Number(b) - Number(a));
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
    return publish(path, async (tmp) => {
      const result = await transfer(files, tmp, true);
      check(
        result.digest === data.digest && result.count === data.count && result.size === data.size,
        'Artifact integrity check failed',
      );
      return { ...result, attempt: candidate, path };
    });
  }
  throw new Error('Artifact not found');
}
export async function runArtifact(operation, read = input, env = process.env, makeStore) {
  const storage = read('storage') || 'local';
  check(['local', 'remote'].includes(storage), 'Invalid storage');
  const repo = id(env.GITHUB_REPOSITORY_ID);
  const current = id(env.GITHUB_RUN_ID);
  const run = operation === 'upload' ? current : id(read('run-id') || current);
  const name = read('name');
  check(namePattern.test(name) && read('path'), 'Invalid artifact name or path');
  const path = resolve(read('path'));
  check(!/[\r\n]/.test(path) && path !== parse(path).root, 'Unsafe path');
  const args = { repo, run, name, path, attempt: id(env.GITHUB_RUN_ATTEMPT), otherRun: run !== current };
  if (operation === 'upload') {
    const days = read('retention-days') || (storage === 'remote' ? '3' : '7');
    const hidden = read('include-hidden-files') || 'false';
    args.policy = read('if-no-files-found') || 'error';
    check(positive.test(days) && Number(days) <= 90, 'Invalid retention-days');
    check(
      ['true', 'false'].includes(hidden) && ['error', 'warn', 'ignore'].includes(args.policy),
      'Invalid upload option',
    );
    args.hidden = hidden === 'true';
    args.ttl = Number(days) * day;
  } else {
    args.expected = read('expected-digest');
    check(
      (!args.otherRun && !args.expected) || /^[a-f0-9]{64}$/.test(args.expected),
      'Expected SHA-256 required for cross-run downloads',
    );
    args.exact = read('run-attempt');
    if (args.exact) {
      id(args.exact);
      check(args.otherRun || BigInt(args.exact) <= BigInt(args.attempt), 'Artifact not found');
    }
  }
  let result;
  if (storage === 'remote') {
    const { remote } = await import('./remote.mjs');
    result = await remote(operation, args, read, makeStore);
  } else {
    const root = await storageRoot(read('storage-root') || '/var/lib/mostorm/artifacts');
    check(
      !/[\r\n]/.test(root) && path !== root && !path.startsWith(root + '/') && !root.startsWith(path + '/'),
      'Unsafe path or storage overlap',
    );
    args.base = join(root, repo, run);
    result = await (operation === 'upload' ? upload : download)(args);
  }
  if (!result) {
    check(args.policy !== 'error', 'No files found');
    if (args.policy === 'warn') console.log('::warning::No files found');
    return;
  }
  return { ...result, repo, run, name };
}

export async function main(operation) {
  try {
    const result = await runArtifact(operation);
    if (!result) return;
    const { repo, run, name } = result;
    const key = [repo, run, result.attempt, name].join('/');
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `artifact-id=${key}\nartifact-path=${result.path}\nartifact-digest=${result.digest}\nartifact-size=${result.size}\nrun-attempt=${result.attempt}\n`,
    );
    console.log(`${operation}: ${key} (${result.count} files, ${result.size} bytes, SHA256 ${result.digest})`);
  } catch (e) {
    console.error('Artifact action failed:', e.message.replace(/[\r\n]/g, ' '));
    process.exitCode = 1;
  }
}
