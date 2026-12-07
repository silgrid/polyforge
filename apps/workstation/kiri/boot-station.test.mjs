// carries: apps/workstation/kiri/boot-station.sh (stage 0 entry, boot/CONTRACT.md §I1.1)
// The Harness configuration migration that lived here moved to stage 1 (launcher/, M-design §2.2).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./boot-station.sh', import.meta.url));
const NODE = '/opt/polyforge/node/bin/node';

// The script calls node by its absolute path; the fixture runs a copy whose only change is that path, pointing at a
// fake node that records its arguments, HOME, what fd 9 is and its umask, then optionally holds the lock. A `node` on PATH
// would be a bug: it records to a separate file the tests assert stays absent.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pf-boot-station-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const fake = '#!/bin/sh\n{ printf "%s\\n" "HOME=$HOME" "FD9=$(readlink /proc/$$/fd/9 2>/dev/null)" "UMASK=$(umask)" "$@"; } > "$FAKE_LOG"\n' +
    '[ -z "$FAKE_HOLD" ] || sleep "$FAKE_HOLD"\n';
  await writeFile(join(root, 'abs-node'), fake, { mode: 0o755 });
  await writeFile(join(bin, 'node'), '#!/bin/sh\ntouch "$FAKE_LOG.path-node"\n', { mode: 0o755 });
  const script = join(root, 'boot-station.sh');
  const text = await readFile(source, 'utf8');
  assert.ok(text.includes(`node=${NODE}\n`));
  await writeFile(script, text.replace(`node=${NODE}\n`, `node=${join(root, 'abs-node')}\n`), { mode: 0o755 });
  const state = join(root, 'state');
  await mkdir(state);
  const home = join(state, 'home');
  const env = (log, hold = '') => ({ PATH: `${bin}:${process.env.PATH}`, HOME: home, PF_STATION_STATE: state,
    FAKE_LOG: join(root, log), FAKE_HOLD: hold });
  // The caller's umask is 077 (a shell on an older host): what node gets must not depend on it.
  const boot = (log = 'node.log') => spawnSync('bash', ['-c', 'umask 077; exec bash "$0"', script], { env: env(log), encoding: 'utf8' });
  const logged = async (log = 'node.log') => (await readFile(join(root, log), 'utf8')).trim().split('\n');
  return { root, bin, script, state, home, env, boot, logged };
}

const mode = async path => (await stat(path)).mode & 0o777;

test('takes the lock on fd 9, creates HOME 0700, execs node by absolute path with umask 022: bundle.mjs boot', async t => {
  const { root, state, home, boot, logged } = await fixture(t);
  const result = boot();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(await logged(), [`HOME=${home}`, `FD9=${join(state, 'components/supervisor.lock')}`, 'UMASK=0022',
    '--disable-warning=ExperimentalWarning', '/opt/polyforge/bootstrap/bundle.mjs', 'boot']);
  assert.equal(await mode(home), 0o700);
  assert.equal(await mode(join(state, 'components')), 0o700);
  assert.equal(await mode(join(state, 'components/supervisor.lock')), 0o600);
  await assert.rejects(stat(join(root, 'node.log.path-node')), { code: 'ENOENT' });
  // A later boot tightens HOME again.
  await chmod(home, 0o755);
  assert.equal(boot().status, 0);
  assert.equal(await mode(home), 0o700);
});

test('a second container on the same state volume stops at the supervisor lock', async t => {
  const { root, script, env, boot, logged } = await fixture(t);
  const holder = spawn('bash', [script], { env: env('holder.log', '5'), stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  for (let i = 0; i < 100; i++) {
    if (await stat(join(root, 'holder.log')).catch(() => undefined)) break;
    await delay(50);
  }
  assert.equal((await logged('holder.log')).at(-1), 'boot');
  const second = boot('second.log');
  assert.equal(second.status, 1);
  await assert.rejects(stat(join(root, 'second.log')), { code: 'ENOENT' });
});

test('invoked as pf it runs bundle.mjs run-pf with umask 022 without touching HOME or the state volume', async t => {
  const { root, bin, script, home, env, logged } = await fixture(t);
  await symlink(script, join(bin, 'pf'));
  const result = spawnSync('bash', ['-c', 'umask 077; exec bash "$0" "$@"', join(bin, 'pf'), '--json', 'version'],
    { env: env('pf.log'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await logged('pf.log'))[2], 'UMASK=0022');
  assert.deepEqual((await logged('pf.log')).slice(3),
    ['--disable-warning=ExperimentalWarning', '/opt/polyforge/bootstrap/bundle.mjs', 'run-pf', '--json', 'version']);
  await assert.rejects(stat(home), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'state/components')), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'pf.log.path-node')), { code: 'ENOENT' });
});

test('with the real bootloader: boot finds the lock held (B1) and a bare bundle.mjs boot does not', async t => {
  // End to end through the real bundle.mjs: the abs-node fake is replaced by the test's node and a temporary image.
  const { root, home } = await fixture(t);
  const { image } = await import('../boot/test/harness.mjs');
  const img = image(t);
  (await img.serve()).publish('0.3.0-dev.28');   // the seedless first boot downloads it (boot/CONTRACT.md 附录 B2)
  const node = join(root, 'real-node');
  await writeFile(node, `#!/bin/sh\nshift 2\nexec '${process.execPath}' --disable-warning=ExperimentalWarning '${img.bundle}' "$@"\n`, { mode: 0o755 });
  const text = (await readFile(source, 'utf8')).replace(`node=${NODE}\n`, `node=${node}\n`);
  const script = join(root, 'real.sh');
  await writeFile(script, text, { mode: 0o755 });
  const env = { ...img.env, HOME: home, PF_STATION_STATE: img.state };
  const child = spawn('bash', [script], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  for (let i = 0; i < 200 && !stderr.includes('bootloader ready'); i++) await delay(25);
  assert.match(stderr, /bootloader ready/);
  child.kill('SIGTERM');
  const code = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(code, 0, stderr);
  const bare = spawnSync(process.execPath, [img.bundle, 'boot'], { env, encoding: 'utf8' });
  assert.equal(bare.status, 3);
  assert.equal(bare.stderr.trimEnd().split('\n').at(-1), 'lock-not-held');
});
