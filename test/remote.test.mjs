import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { runArtifact } from '../src/artifact.mjs';
import { ossStore } from '../src/storage/oss.mjs';
import bundled from '../dist/vendor.cjs';

const env = { GITHUB_REPOSITORY_ID: '11', GITHUB_RUN_ID: '22', GITHUB_RUN_ATTEMPT: '1' };
const config = {
  storage: 'remote',
  provider: 'oss',
  bucket: 'example-bucket',
  region: 'cn-hangzhou',
  'access-key-id': 'placeholder',
  'access-key-secret': 'example-not-a-credential',
  name: 'win-app',
};
const key = 'artifacts/11/22/1/win-app.zip';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function setup(t, makeStore) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'artifact-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(root, 'source');
  const dest = join(root, 'result');
  mkdirSync(source);
  writeFileSync(join(source, 'start.exe'), 'demo');
  writeFileSync(join(source, '.env'), 'hidden');
  const objects = new Map();
  const store = {
    async put(name, file, metadata) {
      assert(!objects.has(name));
      objects.set(name, { bytes: readFileSync(file), metadata });
    },
    async get(name) {
      const data = objects.get(name);
      if (!data) throw new Error('Artifact not found');
      return { stream: Readable.from([data.bytes]), metadata: data.metadata };
    },
    async *keys(prefix) {
      for (const k of objects.keys()) if (k.startsWith(prefix)) yield k;
    },
  };
  function call(op, options = {}, attempt = '1') {
    const args = { ...config, path: op === 'upload' ? source : dest, ...options };
    return runArtifact(op, (k) => args[k] ?? '', { ...env, GITHUB_RUN_ATTEMPT: attempt }, makeStore || (() => store));
  }
  return { root, source, dest, objects, call, store };
}

test('远程目录跨平台往返，过滤隐藏文件并拒绝覆盖', async (t) => {
  const { call, objects, source, dest } = setup(t);
  mkdirSync(join(source, '中文 目录'));
  writeFileSync(join(source, '中文 目录', 'empty'), '');
  const up = await call('upload');
  assert.equal(up.path, 'oss://example-bucket/' + key);
  assert.equal(up.count, 2);
  assert.equal(up.size, 4);
  assert.equal(up.digest, digest(objects.get(key).bytes));
  assert(objects.get(key).metadata.expiresAt - Date.now() <= 3 * 86400000);
  const result = await call('download', { 'expected-digest': up.digest });
  assert.equal(result.digest, up.digest);
  assert.equal(readFileSync(join(dest, 'start.exe'), 'utf8'), 'demo');
  assert.equal(readFileSync(join(dest, '中文 目录', 'empty')).length, 0);
  assert(!existsSync(join(dest, '.env')));
  await assert.rejects(call('download'), /already exists/);
});

test('单文件、隐藏文件、重试回退、固定尝试和跨运行摘要', async (t) => {
  const { call, source, root, dest, store } = setup(t);
  const first = await call('upload', { path: join(source, 'start.exe') });
  await call('upload', { 'include-hidden-files': 'true' }, '2');
  await call('upload', {}, '10');
  const retry = await call('download', {}, '3');
  assert.equal(retry.attempt, '2');
  assert.equal(retry.count, 2);
  assert(existsSync(join(dest, '.env')));
  assert.equal((await call('download', { path: join(root, 'other') }, '12')).attempt, '10');
  await assert.rejects(call('download', { 'run-attempt': '2' }), /not found/);
  const pin = { path: join(root, 'pinned'), 'run-attempt': '1', 'run-id': '22' };
  assert.equal((await call('download', pin, '3')).digest, first.digest);
  const lookup = (d) =>
    runArtifact(
      'download',
      (k) => ({ ...config, ...pin, path: join(root, 'cross'), 'expected-digest': d })[k],
      { ...env, GITHUB_RUN_ID: '23' },
      () => store,
    );
  await assert.rejects(lookup(''), /SHA-256/);
  assert.equal((await lookup(first.digest)).digest, first.digest);
});

test('过期、元数据损坏、内容损坏或摘要不一致均不发布目录', async (t) => {
  const { call, objects, dest } = setup(t);
  await call('upload');
  const item = objects.get(key);
  await assert.rejects(call('download', { 'expected-digest': '0'.repeat(64) }), /Unexpected/);
  item.bytes[0] ^= 1;
  await assert.rejects(call('download'), /integrity/);
  item.metadata.expiresAt = 1;
  await assert.rejects(call('download'), /expired/);
  item.metadata.count = -1;
  await assert.rejects(call('download'), /Invalid artifact metadata/);
  assert(!existsSync(join(dest, 'start.exe')));
  assert(!existsSync(dest));
});

test('拒绝非移植路径、符号链接及重复路径', async (t) => {
  const { call, objects, dest, root, source } = setup(t);
  const up = await call('upload');
  const item = objects.get(key);
  for (const file of ['CON.txt', 'a/b:ads', 'file.', 'symlink', 'duplicate']) {
    const zip = new bundled.yazl.ZipFile();
    const data = buffer(zip.outputStream);
    zip.addBuffer(Buffer.from('a'), file, { mode: file === 'symlink' ? 0o120777 : 0o100644 });
    if (file === 'duplicate') zip.addBuffer(Buffer.from('b'), 'DUPLICATE');
    zip.end();
    item.bytes = await data;
    item.metadata.digest = digest(item.bytes);
    item.metadata.count = file === 'duplicate' ? 2 : 1;
    assert.notEqual(up.digest, item.metadata.digest);
    await assert.rejects(call('download'), /Unsafe|Invalid|Duplicate/);
    assert(!existsSync(dest));
  }
  symlinkSync(source, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(call('upload', { path: join(root, 'link', 'start.exe') }), /unsafe/);
});

test('配置校验和空输入策略先于网络传输', async (t) => {
  const { call, objects, root } = setup(t);
  for (const options of [
    { storage: 's3' },
    { provider: 's3' },
    { bucket: '../untrusted' },
    { region: 'https://invalid' },
    { name: '../a' },
    { 'access-key-secret': '' },
    { 'retention-days': '91' },
  ]) {
    await assert.rejects(call('upload', options), /Invalid|required|requires/);
  }
  const missing = { path: join(root, 'missing') };
  await assert.rejects(call('upload', missing), /No files/);
  assert.equal(await call('upload', { ...missing, 'if-no-files-found': 'ignore' }), undefined);
  assert.equal(objects.size, 0);
});

test('使用预打包的真实 SDK 访问本机模拟 OSS，检查小文件和多分片上传、摘要与禁止覆盖', async (t) => {
  const objects = new Map();
  const parts = [];
  const requests = [];
  let meta;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const object = url.pathname.slice(1);
    const body = await buffer(req);
    const params = url.searchParams;
    requests.push({
      signed: req.headers.authorization?.startsWith('OSS4-HMAC-SHA256'),
      method: req.method,
      key: object,
    });
    res.setHeader('x-oss-request-id', 'fake');
    res.setHeader('ETag', '"part"');
    if (params.has('uploads')) {
      meta = req.headers['x-oss-meta-artifact'];
      return res.end(
        '<InitiateMultipartUploadResult><Bucket>example-bucket</Bucket><Key>' +
          object +
          '</Key><UploadId>test-upload</UploadId></InitiateMultipartUploadResult>',
      );
    }
    if (params.has('partNumber')) {
      parts[Number(params.get('partNumber')) - 1] = body;
      return res.end();
    }
    if (req.method === 'GET') {
      const saved = objects.get(object);
      res.setHeader('x-oss-meta-artifact', saved.meta);
      return res.end(saved.body);
    }
    if (req.headers['x-oss-forbid-overwrite'] !== 'true' || objects.has(object)) {
      res.statusCode = 409;
      return res.end('<Error><Code>FileAlreadyExists</Code><Message>duplicate</Message></Error>');
    }
    if (req.method === 'POST') {
      objects.set(object, { body: Buffer.concat(parts), meta });
      return res.end(
        '<CompleteMultipartUploadResult><Key>' + object + '</Key><ETag>ok</ETag></CompleteMultipartUploadResult>',
      );
    }
    objects.set(object, { body, meta: req.headers['x-oss-meta-artifact'] });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { call, source, root } = setup(t, (opts) => {
    assert.equal(opts.secure, true);
    assert.equal(opts.region, 'oss-cn-hangzhou');
    const client = new bundled.OSS({ ...opts, cname: true, endpoint: 'http://127.0.0.1:' + server.address().port });
    return ossStore(opts, client);
  });
  const small = await call('upload');
  assert.equal(digest(objects.get(key).body), small.digest);
  await assert.rejects(call('upload'), /already exists/);
  await call('download', { 'expected-digest': small.digest });
  const content = randomBytes(8 * 1024 * 1024 + 500);
  writeFileSync(join(source, 'large.bin'), content);
  const large = await call('upload', { name: 'large' });
  assert.equal(parts.length, 2);
  const dest = join(root, 'big');
  await call('download', { name: 'large', path: dest, 'expected-digest': large.digest });
  assert.equal(digest(readFileSync(join(dest, 'large.bin'))), digest(content));
  assert(requests.every((r) => r.signed));
});

test('分片失败中止上传，SDK 错误不会回显请求信息', async () => {
  let aborted;
  const client = {
    async multipartUpload(key, path, options) {
      await options.progress(0, { uploadId: 'id' });
      throw Object.assign(new Error('secret response'), { status: 403, code: 'AccessDenied' });
    },
    async abortMultipartUpload(key, id) {
      aborted = [key, id];
    },
  };
  await assert.rejects(
    ossStore({}, client).put(key, 'path', {}),
    (e) => e.message === 'OSS request failed (403, AccessDenied)',
  );
  assert.deepEqual(aborted, [key, 'id']);
});
