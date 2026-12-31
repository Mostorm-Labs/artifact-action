import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, parse, sep } from 'node:path';

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export async function stat(path) {
  try {
    return await lstat(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// Start at the actual volume root, including drive letters on Windows.
export async function directory(path, create = false) {
  let parent = parse(path).root;
  for (const part of path.slice(parent.length).split(sep).filter(Boolean)) {
    parent = join(parent, part);
    if (create) {
      try {
        await mkdir(parent, { mode: 0o700 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    check((await stat(parent))?.isDirectory(), `Missing or unsafe directory: ${parent}`);
  }
}

export async function* files(source, hidden) {
  async function* visit(path, relative) {
    const info = await lstat(path);
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) {
        if (hidden || !entry.startsWith('.')) {
          yield* visit(join(path, entry), relative ? relative + '/' + entry : entry);
        }
      }
      return;
    }
    check(info.isFile(), 'Symlinks and special files are not supported');
    yield { path, relative, mode: info.mode & 0o111 ? 0o700 : 0o600, size: info.size };
  }
  await directory(dirname(source));
  const folder = (await lstat(source)).isDirectory();
  if (folder || hidden || !basename(source).startsWith('.')) yield* visit(source, folder ? '' : basename(source));
}

export async function publish(dest, populate) {
  await directory(dirname(dest), true);
  check(!(await stat(dest)), 'Destination already exists; refusing to overwrite');
  const tmp = await mkdtemp(join(dirname(dest), '.staging-'));
  try {
    const result = await populate(tmp);
    if (result) {
      check(!(await stat(dest)), 'Destination already exists; refusing to overwrite');
      await rename(tmp, dest);
    }
    return result;
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
