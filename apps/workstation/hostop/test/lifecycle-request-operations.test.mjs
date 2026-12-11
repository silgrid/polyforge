import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { claimHostOp, readHostOp } from '../state.ts';

const id = 'op_request_fixture';
const entry = fileURLToPath(new URL('../main.ts', import.meta.url));
const linux = fileURLToPath(new URL('../linux.ts', import.meta.url));

test('the versioned request CLI submits only to the same-account operation state', { skip: process.platform !== 'linux' }, async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'hostop-request-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const install = join(scratch, 'installation'), state = join(scratch, 'station'), host = join(state, 'host');
  const release = join(install, 'releases', '1.2.3'), node = join(release, 'runtime/bin/node');
  const script = join(release, 'hostop/hostop.mjs');
  mkdirSync(join(release, 'runtime/bin'), { recursive: true });
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  // Only account discovery is redirected; parser, state API and stdio are the shipped code.
  await build({ entryPoints: [entry], outfile: script, bundle: true, platform: 'node', format: 'esm',
    plugins: [{ name: 'fixture-paths', setup(builder) {
      builder.onResolve({ filter: /^\.\/linux\.ts$/ }, () => ({ path: 'fixture', namespace: 'fixture' }));
      builder.onLoad({ filter: /./, namespace: 'fixture' }, () => ({ resolveDir: scratch, contents: `
        export * from ${JSON.stringify(linux)};
        export const lookupAccount = async key => {
          if (key !== String(process.getuid())) throw Error('unexpected account lookup');
          return { uid: process.getuid() };
        };
        export const accountPaths = () => (${JSON.stringify({ install, state })});
        export const linuxPlatform = () => { throw Error('request must not use the lifecycle platform'); };
        export const rootSetup = () => { throw Error('request must not run root setup'); };
        export const requireRootControlled = path => {
          if (!path.startsWith(${JSON.stringify(`${scratch}/`)})) throw Error('outside fixture');
        };
      ` }));
    } }],
  });
  const cli = (args, env = {}, runtime = node) => {
    const child = spawnSync(runtime, [script, 'request', ...args], {
      encoding: 'utf8', timeout: 5_000, env: { ...env, HOME: scratch, PATH: '/usr/bin:/bin' },
    });
    if (child.error) throw child.error;
    return { exit: child.status, stdout: child.stdout, stderr: child.stderr };
  };
  const request = (action, attempt = '1', op = id) => ['--op', op, '--attempt', attempt, '--action', action];
  const reply = status => ({ exit: status === 'accepted' ? 0 : 1, stdout: `${JSON.stringify({ status })}\n`, stderr: '' });
  const invalid = { exit: 2, stdout: '', stderr: 'hostop-invalid-arguments\n' };

  await t.test('no operation returns stale without creating directories', () => {
    assert.deepEqual(cli(request('force')), reply('stale'));
    assert.equal(existsSync(state), false);
    mkdirSync(state, { mode: 0o700 });
    assert.deepEqual(cli(request('cancel')), reply('stale'));
    assert.equal(existsSync(host), false);
  });

  await t.test('valid requests use the state API; stale attempts, closed windows and terminal records refuse writes', () => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const claim = claimHostOp(host, { id, kind: 'upgrade', cmd: [node, script], client: 'fixture metadata; not transport output' });
    assert.equal(claim.status, 'started');
    assert.deepEqual(cli(request('force', '1', 'different')), reply('stale'));
    assert.deepEqual(cli(request('force', '2')), reply('stale'));
    assert.equal(readHostOp(host).request, undefined);
    assert.deepEqual(cli(request('force')), reply('accepted'));
    assert.equal(readHostOp(host).request, 'force');
    assert.deepEqual(cli(request('cancel')), reply('accepted'));
    assert.equal(readHostOp(host).request, 'cancel');
    assert.deepEqual(cli(request('force')), reply('stale'));
    assert.equal(claim.run.closeRequests('cancel'), true);
    assert.deepEqual(cli(request('cancel')), reply('stale'));
    claim.run.finish({ ev: 'rolled-back' });
    assert.deepEqual(cli(request('cancel')), reply('stale'));
  });

  await t.test('bad flags and values are rejected without echoing arguments', () => {
    for (const args of [[], request('invalid-action'), request('force', '0'), request('force', '01'), request('force', '1e0'),
      request('force', '1.5'), request('force', '9007199254740992'), request('force', '1', 'not an id'),
      [...request('force'), '--attempt', '1'], [...request('force'), '--state', scratch], [...request('force'), '--account', 'root'],
      [...request('force'), '--resume']]) {
      assert.deepEqual(cli(args), invalid);
    }
  });

  await t.test('rejects a host directory with insufficient integrity', () => {
    mkdirSync(host, { recursive: true });
    chmodSync(host, 0o770);
    assert.deepEqual(cli(request('force')), { exit: 2, stdout: '', stderr: 'hostop-host-directory-invalid\n' });
    chmodSync(host, 0o700);
  });

  await t.test('requires the runtime from the same version directory', () => {
    assert.deepEqual(cli(request('force'), {}, process.execPath),
      { exit: 2, stdout: '', stderr: 'hostop-use-versioned-bundle\n' });
  });

  await t.test('refuses a caller that switched install UID through sudo', () => {
    assert.deepEqual(cli(request('force'), { SUDO_UID: String(process.getuid() + 1) }),
      { exit: 2, stdout: '', stderr: 'hostop-lifecycle-use-install-account\n' });
  });

  await t.test('unreadable operation state is an error, not stale, and is not printed', () => {
    const active = join(host, 'host-op.json');
    writeFileSync(active, '{"client":"fixture metadata",', { flag: 'wx', mode: 0o600 });
    try {
      assert.deepEqual(cli(request('cancel')), { exit: 2, stdout: '', stderr: 'hostop-cannot-run\n' });
    } finally { rmSync(active); }
  });
});
