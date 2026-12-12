import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { build } from 'esbuild';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ordinaryCleanup } from '../ordinary-cleanup.ts';
import test from 'node:test';
import { ordinaryUninstallInput } from '../ordinary-uninstall-input.ts';

const id = 'a'.repeat(32);

test('versioned ordinary CLI leaves the existing cursor on nonzero exit, then cleans up on retry', { skip: process.getuid() === 0 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ordinary-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const install = join(dir, 'install'), state = join(dir, 'state'), host = join(state, 'host');
  const bundle = join(install, 'releases/1.2.3'), script = join(bundle, 'hostop/hostop.mjs'), runtime = join(bundle, 'runtime/bin/node');
  mkdirSync(host, { recursive: true });
  mkdirSync(join(bundle, 'hostop'), { recursive: true });
  mkdirSync(join(bundle, 'runtime/bin'), { recursive: true });
  copyFileSync(process.execPath, runtime, constants.COPYFILE_FICLONE);
  writeFileSync(join(bundle, '.release.json'), JSON.stringify({ version: '1.2.3', source: { type: 'dev', sha256: 'a'.repeat(64) } }));
  const file = name => new URL(`../${name}`, import.meta.url).pathname;
  await build({ entryPoints: [file('main.ts')], outfile: script, platform: 'node', format: 'esm', bundle: true,
    plugins: [{ name: 'fixture', setup(builder) {
      builder.onResolve({ filter: /^\.(?:\/linux|\/ordinary-uninstall-linux)\.ts$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, args => ({ resolveDir: dir, contents: args.path === './linux.ts' ? `
        export * from ${JSON.stringify(file('linux.ts'))};
        export const lookupAccount = async () => ({uid:process.getuid()});
        export const accountPaths = () => (${JSON.stringify({ install, state })});` : `
        export const linuxOrdinaryUninstallPlatform = async () => ({ hostDir:${JSON.stringify(host)},
          preflight:async()=>{}, pause:async()=>true, hold:async()=>{},
          cleanupKeepData:async()=> (await import('node:fs')).writeFileSync(${JSON.stringify(join(dir, 'cleaned'))}, 'fixture') });` }));
    } }],
  });
  for (const code of [1, 0]) {
    const child = spawn(runtime, [script, 'uninstall', '--op', id, '--from', '1.2.3', '--client', 'fixture', ...(code ? [] : ['--resume'])]);
    child.stdout.setEncoding('utf8');
    const done = once(child, 'exit');
    const [ready] = await Promise.race([once(child.stdout, 'data'), done]);
    assert.equal(ready, `polyforge-ordinary-uninstall-apply ${id}\n`);
    assert(!existsSync(join(dir, 'cleaned')));
    child.stdin.end(JSON.stringify({ code }) + '\n');
    assert.deepEqual(await done, [code, null]);
    assert.equal(existsSync(join(dir, 'cleaned')), code === 0);
  }
});
test('the ordinary subprocess waits for the nonsecret system result, and EOF is not success', async () => {
  for (const [line, expected] of [['{"code":0}\n', { status: 'reply', code: 0, stdout: '', stderr: '' }],
    ['{"code":1}\n', { status: 'reply', code: 1, stdout: '', stderr: '' }], ['', { status: 'unknown' }],
    ['cancel\n', { status: 'not-dispatched' }],
    ['{"code":0,"extra":true}\n', { status: 'unknown' }], ['x'.repeat(400), { status: 'unknown' }]]) {
    const input = new PassThrough(), output = new PassThrough();
    let ready = '';
    output.on('data', chunk => { ready += chunk; });
    const result = ordinaryUninstallInput(input, output).apply(id, new AbortController().signal);
    assert.equal(ready, `polyforge-ordinary-uninstall-apply ${id}\n`);
    input.end(line);
    assert.deepEqual(await result, expected);
  }
});

test('without a bundle, only the same cleanup cursor can archive completion and preserve data', { skip: process.getuid() === 0 }, t => {
  const home = mkdtempSync(join(tmpdir(), 'ordinary-resume-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const host = join(home, '.local/state/polyforge/station/host');
  const install = join(home, '.local/lib/polyforge');
  const events = join(host, 'ops', `${id}.jsonl`);
  for (const dir of [join(host, 'ops'), install]) mkdirSync(dir, { recursive: true });
  const active = join(host, 'host-op.json');
  const state = { id, v: 1, kind: 'uninstall', phase: 'running', requestsClosed: true, attempt: 1, pid: 42, bootId: 'old-boot' };
  writeFileSync(events, '{"ev":"start","attempt":1}\n');
  writeFileSync(join(host, 'host-op.lock'), '');
  writeFileSync(join(host, 'hold'), 'keep');
  writeFileSync(join(install, 'partial'), 'remove');
  const script = 'import pwd, sys, types\npwd.getpwuid = lambda uid: types.SimpleNamespace(pw_dir=sys.argv[2])\n' + ordinaryCleanup;
  const run = (op = id) => spawnSync('/usr/bin/python3', ['-I', '-S', '-c', script, String(process.getuid()), home, op]).status;
  writeFileSync(active, JSON.stringify({ ...state, step: 'ordinary-system' }));
  assert.equal(run(), 1);
  assert(existsSync(install));
  writeFileSync(active, JSON.stringify({ ...state, step: 'ordinary-cleanup' }));
  assert.equal(run('b'.repeat(32)), 1);
  assert.equal(run(), 0);
  assert(!existsSync(install) && !existsSync(active));
  assert.equal(readFileSync(join(host, 'hold'), 'utf8'), 'keep');
  assert.equal(JSON.parse(readFileSync(join(host, 'host-op.last.json'), 'utf8')).id, id);
  assert.equal(JSON.parse(readFileSync(events, 'utf8').trim().split('\n').at(-1)).ev, 'committed');
  assert.equal(run(), 1);
});
