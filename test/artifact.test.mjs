import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'local-artifact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'storage');
  mkdirSync(root); mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist/file'), 'hello');
  writeFileSync(join(dir, 'dist/.env'), 'hidden');
  const output = join(dir, 'output');
  function run(op, inputs = {}, options = {}) {
    const env = { GITHUB_REPOSITORY_ID: '11', GITHUB_RUN_ID: '22', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: output,
      'INPUT_STORAGE-ROOT': root, INPUT_NAME: 'web', INPUT_PATH: op === 'upload' ? 'dist' : 'restored', ...inputs };
    const script = op === 'cleanup' ? 'src/cleanup.mjs' : `${op}/index.mjs`;
    const args = op === 'cleanup' ? [root, ...(options.apply ? ['--apply'] : [])] : [];
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../'+script, import.meta.url)), ...args], { cwd: dir, env, encoding: 'utf8' });
    if (options.error) { assert.equal(result.status, 1); assert.match(result.stderr, options.error); return; }
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
  }
  return { dir, root, run, stored: join(root, '11/22/1/web') };
}

test('round trip, hidden file exclusion and retry fallback', t => {
  const {dir, run} = setup(t);
  const up = run('upload'); assert.equal(up['artifact-size'], '5');
  const down = run('download', {GITHUB_RUN_ATTEMPT: '2', 'INPUT_EXPECTED-DIGEST': up['artifact-digest']});
  assert.equal(down['run-attempt'], '1'); assert.equal(down['artifact-id'], '11/22/1/web');
  assert.equal(readFileSync(join(dir,'restored/file'),'utf8'), 'hello');
  assert(!existsSync(join(dir,'restored/.env')));
  run('download', {}, {error: /already exists/}); run('upload', {}, {error: /already exists/});
});
test('newest attempt, pinned attempt and cross-run scope', t => {
  const {run} = setup(t); const up = run('upload');
  run('upload',{GITHUB_RUN_ATTEMPT:'2', 'INPUT_INCLUDE-HIDDEN-FILES':'true'});
  assert.equal(run('download',{GITHUB_RUN_ATTEMPT:'3'})['artifact-size'],'11');
  const inputs = {GITHUB_RUN_ID:'23', 'INPUT_RUN-ID':'22', 'INPUT_RUN-ATTEMPT':'1', INPUT_PATH:'pinned'};
  run('download',inputs,{error:/SHA-256/});
  run('download',{...inputs,'INPUT_EXPECTED-DIGEST':'0'.repeat(64)},{error:/Unexpected/});
  assert.equal(run('download',{...inputs,'INPUT_EXPECTED-DIGEST':up['artifact-digest']})['artifact-size'],'5');
  run('download',{GITHUB_REPOSITORY_ID:'12'},{error:/Missing/});
});
test('tampering does not expose partial output', t => {
  const {dir, stored, run} = setup(t); run('upload');
  writeFileSync(join(stored,'files/file'),'other'); run('download',{}, {error:/integrity/});
  assert(!existsSync(join(dir,'restored')));
});
test('reject traversal, symlinks and overlap', t => {
  const {dir,root,run} = setup(t);
  run('upload',{INPUT_NAME:'../bad'},{error:/Invalid/});
  run('upload',{INPUT_PATH:root},{error:/overlap/});
  symlinkSync('file',join(dir,'dist/link')); run('upload',{}, {error:/Symlinks/});
  symlinkSync(dir,join(root,'11/22/1/evil'));run('download',{INPUT_NAME:'evil'},{error:/Invalid/});
});
test('no-files policy, file input, expiry and explicit cleanup', t => {
  const {dir,stored,run} = setup(t);
  run('upload',{INPUT_PATH:'missing'},{error:/No files/});
  run('upload',{INPUT_PATH:'missing','INPUT_IF-NO-FILES-FOUND':'warn'});assert(!existsSync(stored));
  run('upload',{INPUT_PATH:'dist/file'}); run('cleanup',{}, {apply:true});
  const meta = join(stored,'metadata.json');const m=JSON.parse(readFileSync(meta));m.expiresAt=1;writeFileSync(meta,JSON.stringify(m));
  run('download',{}, {error:/expired/}); run('cleanup');assert(existsSync(stored));
  run('cleanup',{}, {apply:true});assert(!existsSync(stored));assert(existsSync(join(dir,'dist/file')));
});
