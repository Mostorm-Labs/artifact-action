import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import bundled from '../dist/vendor.cjs';
import { check, files, publish, stat } from './files.mjs';
import { ossConfig, ossStore } from './storage/oss.mjs';

const { yazl, yauzl } = bundled;
const maxSize = 32 * 1024 ** 3;
const maxFiles = 100000;

// Use a portable subset of paths even for uploads from case-sensitive systems.
function validatePath(name, seen) {
  for (const part of name.split('/')) {
    check(
      part &&
        part !== '.' &&
        part !== '..' &&
        !/[\x00-\x1f\\:*?"<>|]|[. ]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      'Unsafe archive path',
    );
  }
  const normalized = name.normalize('NFC').toLowerCase();
  check(!seen.has(normalized), 'Duplicate archive path');
  seen.add(normalized);
}

async function saveArchive(stream, path) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(
    stream,
    async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        check(size <= maxSize, 'Archive too large');
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(path, { flags: 'wx', mode: 0o600 }),
  );
  return hash.digest('hex');
}

async function pack(path, hidden, archive) {
  const entries = [];
  const seen = new Set();
  let size = 0;
  if (await stat(path)) {
    for await (const file of files(path, hidden)) {
      validatePath(file.relative, seen);
      size += file.size;
      check(size <= maxSize && entries.length < maxFiles, 'Artifact exceeds size or file count limit');
      entries.push(file);
    }
  }
  if (!entries.length) return;
  const zip = new yazl.ZipFile();
  zip.on('error', (err) => zip.outputStream.destroy(err));
  const saved = saveArchive(zip.outputStream, archive);
  try {
    for (const file of entries) {
      zip.addReadStreamLazy(file.relative, { mode: 0o100000 | file.mode, size: file.size }, (callback) => {
        const stream = createReadStream(file.path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW });
        stream.on('error', (err) => zip.outputStream.destroy(err));
        callback(null, stream);
      });
    }
    zip.end();
  } catch (error) {
    zip.outputStream.destroy(error);
  }
  return { digest: await saved, count: entries.length, size };
}

async function unpack(archive, dest, meta) {
  const zip = await yauzl.openPromise(archive, { strictFileNames: true });
  const seen = new Set();
  let size = 0;
  try {
    check(zip.entryCount === meta.count, 'Artifact file count mismatch');
    for await (const entry of zip.eachEntry()) {
      validatePath(entry.fileName, seen);
      const mode = entry.externalFileAttributes >>> 16;
      check((mode & 0o170000) === 0o100000 && !entry.isEncrypted(), 'Invalid archive entry type');
      size += entry.uncompressedSize;
      check(size <= meta.size, 'Artifact size mismatch');
      const target = join(dest, entry.fileName);
      const permission = mode & 0o111 ? 0o700 : 0o600;
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(
        await zip.openReadStreamPromise(entry),
        createWriteStream(target, { flags: 'wx', mode: permission }),
      );
      if (process.platform !== 'win32') await chmod(target, permission);
    }
    check(size === meta.size && seen.size === meta.count, 'Artifact integrity check failed');
  } finally {
    zip.close();
  }
}

async function selectAttempt(store, prefix, { name, exact, attempt, otherRun }) {
  if (exact) return exact;
  if (!otherRun && attempt === '1') return attempt;
  let latest;
  for await (const key of store.keys(prefix)) {
    if (!key.startsWith(prefix)) continue;
    const [candidate, file, extra] = key.slice(prefix.length).split('/');
    if (extra !== undefined || file !== name + '.zip' || !/^[1-9][0-9]{0,19}$/.test(candidate)) continue;
    if (!otherRun && BigInt(candidate) > BigInt(attempt)) continue;
    if (!latest || BigInt(candidate) > BigInt(latest)) latest = candidate;
  }
  check(latest, 'Artifact not found');
  return latest;
}

export async function remote(operation, args, input, makeStore = ossStore) {
  check(input('provider') === 'oss', 'Remote storage requires provider: oss');
  const options = ossConfig(input);
  const store = makeStore(options);
  const { repo, run, name, path, expected } = args;
  const prefix = `artifacts/${repo}/${run}/`;
  const uploading = operation === 'upload';
  const attempt = uploading ? args.attempt : await selectAttempt(store, prefix, args);
  const key = prefix + attempt + '/' + name + '.zip';
  const temp = await mkdtemp(join(tmpdir(), 'artifact-oss-'));
  const archive = join(temp, 'payload.zip');
  try {
    if (uploading) {
      const result = await pack(path, args.hidden, archive);
      if (!result) return;
      const data = { format: 1, ...result, expiresAt: Date.now() + args.ttl };
      await store.put(key, archive, data);
      return { ...result, attempt, path: 'oss://' + options.bucket + '/' + key };
    }
    return await publish(path, async (dest) => {
      const { stream, metadata: data } = await store.get(key);
      try {
        check(
          data?.format === 1 &&
            Number.isSafeInteger(data.expiresAt) &&
            Number.isSafeInteger(data.count) &&
            data.count > 0 &&
            data.count <= maxFiles &&
            Number.isSafeInteger(data.size) &&
            data.size >= 0 &&
            data.size <= maxSize &&
            /^[a-f0-9]{64}$/.test(data.digest),
          'Invalid artifact metadata',
        );
        check(data.expiresAt > Date.now(), 'Artifact expired');
        check(!expected || data.digest === expected, 'Unexpected artifact digest');
        const digest = await saveArchive(stream, archive).catch(() => {
          throw new Error('OSS archive download failed');
        });
        check(digest === data.digest, 'Artifact integrity check failed');
        await unpack(archive, dest, data);
        return { digest, size: data.size, count: data.count, attempt, path };
      } finally {
        stream.destroy();
      }
    });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
