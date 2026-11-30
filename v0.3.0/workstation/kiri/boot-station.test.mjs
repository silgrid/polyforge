// carries: v0.3.0/workstation/kiri/boot-station.sh
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./boot-station.sh', import.meta.url));
const realMv = spawnSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim();

// A fake `node` records its arguments and HOME, then optionally holds the lock.
// The fake `mv` renames like mv; with FAKE_KILL_AFTER_MV=N it kills the boot
// right after the Nth rename, the way a crash or `docker kill` would.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pf-boot-station-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "HOME=$HOME" "$@" > "$FAKE_LOG"\n' +
    '[ -z "$FAKE_HOLD" ] || sleep "$FAKE_HOLD"\n', { mode: 0o755 });
  await writeFile(join(bin, 'mv'), `#!/bin/sh\n'${realMv}' "$@" || exit\n` +
    'count=$(($(cat "$FAKE_MV_COUNT" 2>/dev/null || echo 0) + 1))\necho "$count" > "$FAKE_MV_COUNT"\n' +
    '[ "$count" != "$FAKE_KILL_AFTER_MV" ] || kill -KILL "$PPID"\n', { mode: 0o755 });
  const state = join(root, 'state');
  await mkdir(state);
  const home = join(state, 'home');
  const env = (log, hold = '') => ({ PATH: `${bin}:${process.env.PATH}`, HOME: home, PF_STATION_STATE: state,
    FAKE_LOG: join(root, log), FAKE_HOLD: hold, FAKE_MV_COUNT: join(root, 'mv.count'), FAKE_KILL_AFTER_MV: '' });
  const boot = (log = 'node.log', extra = {}) =>
    spawnSync('bash', [script], { env: { ...env(log), ...extra }, encoding: 'utf8' });
  const logged = async (log = 'node.log') => (await readFile(join(root, log), 'utf8')).trim().split('\n');
  return { root, bin, state, home, env, boot, logged };
}

const mode = async path => (await stat(path)).mode & 0o777;
const gone = path => assert.rejects(lstat(path), { code: 'ENOENT' });

// A state volume from the old image: CLAUDE_CONFIG_DIR=<state>/claude kept
// Claude Code's main state file inside that directory.
async function oldVolume(state) {
  await mkdir(join(state, 'pi'));
  await writeFile(join(state, 'pi/auth.json'), 'pi credentials');
  await mkdir(join(state, 'claude'));
  await writeFile(join(state, 'claude/.credentials.json'), 'claude credentials');
  await writeFile(join(state, 'claude/.claude.json'), 'claude state');
}

async function assertMigrated(state, home) {
  assert.equal(await readFile(join(home, '.pi/agent/auth.json'), 'utf8'), 'pi credentials');
  assert.equal(await readFile(join(home, '.claude/.credentials.json'), 'utf8'), 'claude credentials');
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  await gone(join(home, '.claude/.claude.json'));
  await gone(join(state, 'pi'));
  await gone(join(state, 'claude'));
}

test('creates HOME 0700 and moves the old harness configuration to its defaults once', async t => {
  const { state, home, boot, logged } = await fixture(t);
  await oldVolume(state);
  const first = boot();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  assert.deepEqual(await logged(), [`HOME=${home}`, '/opt/polyforge/bootstrap/bundle.mjs', 'supervise']);
  assert.equal(await mode(home), 0o700);
  assert.equal(await mode(join(home, '.pi')), 0o700);
  await assertMigrated(state, home);

  // A later boot tightens HOME again and never replaces adopted configuration.
  await chmod(home, 0o755);
  await mkdir(join(state, 'pi'));
  await writeFile(join(state, 'pi/auth.json'), 'stale');
  await mkdir(join(state, 'claude'));
  await writeFile(join(state, 'claude/.claude.json'), 'stale');
  const again = boot();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await mode(home), 0o700);
  assert.equal(await readFile(join(home, '.pi/agent/auth.json'), 'utf8'), 'pi credentials');
  assert.equal(await readFile(join(state, 'pi/auth.json'), 'utf8'), 'stale');
  assert.equal(await readFile(join(home, '.claude/.credentials.json'), 'utf8'), 'claude credentials');
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  assert.equal(await readFile(join(state, 'claude/.claude.json'), 'utf8'), 'stale');
});

test('moves .claude.json out of ~/.claude where an earlier boot moved the directory without it', async t => {
  const { home, boot } = await fixture(t);
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude/.credentials.json'), 'claude credentials');
  await writeFile(join(home, '.claude/.claude.json'), 'claude state');
  const result = boot();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  assert.equal(await readFile(join(home, '.claude/.credentials.json'), 'utf8'), 'claude credentials');
  await gone(join(home, '.claude/.claude.json'));

  // An existing ~/.claude.json is never replaced; the other copy stays where it is.
  await writeFile(join(home, '.claude/.claude.json'), 'older state');
  const again = boot();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
  assert.equal(await readFile(join(home, '.claude/.claude.json'), 'utf8'), 'older state');
});

test('a boot killed after any rename of the migration finishes it on restart', async t => {
  // Three renames: <state>/pi, then <state>/claude/.claude.json, then <state>/claude.
  for (const killAfter of ['1', '2', '3']) {
    const { state, home, boot, logged } = await fixture(t);
    await oldVolume(state);
    const killed = boot('killed.log', { FAKE_KILL_AFTER_MV: killAfter });
    assert.equal(killed.signal, 'SIGKILL', `kill after rename ${killAfter}: ${killed.stderr}`);
    if (killAfter === '2') {
      // Half migrated the other way round: the file moved, its old directory did not.
      assert.equal(await readFile(join(home, '.claude.json'), 'utf8'), 'claude state');
      assert.equal(await readFile(join(state, 'claude/.credentials.json'), 'utf8'), 'claude credentials');
      await gone(join(home, '.claude'));
    }
    const restart = boot();
    assert.equal(restart.status, 0, restart.stderr);
    assert.equal((await logged())[2], 'supervise');
    await assertMigrated(state, home);
  }
});

test('a symbolic link is never moved or followed into another tree, only logged', async t => {
  const outside = async root => {
    const dir = join(root, 'elsewhere');
    await mkdir(dir);
    await writeFile(join(dir, '.claude.json'), 'outside state');
    return dir;
  };
  const assertLeft = (stderr, from, link) =>
    assert.ok(stderr.includes(`boot-station: left ${from} in place: ${link} is a symbolic link\n`), stderr);

  // The old state file is a link: the directory moves and carries the link along, unread.
  {
    const { root, state, home, boot } = await fixture(t);
    const dir = await outside(root);
    await mkdir(join(state, 'claude'));
    await writeFile(join(state, 'claude/.credentials.json'), 'claude credentials');
    await symlink(join(dir, '.claude.json'), join(state, 'claude/.claude.json'));
    const result = boot();
    assert.equal(result.status, 0, result.stderr);
    assertLeft(result.stderr, join(state, 'claude/.claude.json'), join(state, 'claude/.claude.json'));
    await gone(join(home, '.claude.json'));
    assert.equal(await readFile(join(home, '.claude/.credentials.json'), 'utf8'), 'claude credentials');
    assert.equal(await readlink(join(home, '.claude/.claude.json')), join(dir, '.claude.json'));
    // The next boot meets the same link in ~/.claude and still leaves it there.
    const again = boot();
    assert.equal(again.status, 0, again.stderr);
    assertLeft(again.stderr, join(home, '.claude/.claude.json'), join(home, '.claude/.claude.json'));
    await gone(join(home, '.claude.json'));
    assert.equal(await readFile(join(dir, '.claude.json'), 'utf8'), 'outside state');
  }

  // The old directory is a link: neither it nor the state file read through it moves.
  {
    const { root, state, home, boot } = await fixture(t);
    const dir = await outside(root);
    await symlink(dir, join(state, 'claude'));
    const result = boot();
    assert.equal(result.status, 0, result.stderr);
    assertLeft(result.stderr, join(state, 'claude/.claude.json'), join(state, 'claude'));
    assertLeft(result.stderr, join(state, 'claude'), join(state, 'claude'));
    await gone(join(home, '.claude'));
    await gone(join(home, '.claude.json'));
    assert.equal(await readlink(join(state, 'claude')), dir);
    assert.equal(await readFile(join(dir, '.claude.json'), 'utf8'), 'outside state');
  }

  // ~/.claude is a link: the state file inside the linked tree stays there.
  {
    const { root, home, boot } = await fixture(t);
    const dir = await outside(root);
    await mkdir(home, { recursive: true });
    await symlink(dir, join(home, '.claude'));
    const result = boot();
    assert.equal(result.status, 0, result.stderr);
    assertLeft(result.stderr, join(home, '.claude/.claude.json'), join(home, '.claude'));
    await gone(join(home, '.claude.json'));
    assert.equal(await readFile(join(dir, '.claude.json'), 'utf8'), 'outside state');
  }
});

test('a fresh state volume boots without old directories', async t => {
  const { home, boot } = await fixture(t);
  const result = boot();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(await mode(home), 0o700);
  await assert.rejects(stat(join(home, '.pi')), { code: 'ENOENT' });
  await assert.rejects(stat(join(home, '.claude')), { code: 'ENOENT' });
  await assert.rejects(stat(join(home, '.claude.json')), { code: 'ENOENT' });
});

test('a second bootstrap on the same state volume stops at the supervisor lock', async t => {
  const { root, env, boot, logged } = await fixture(t);
  const holder = spawn('bash', [script], { env: env('holder.log', '5'), stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  for (let i = 0; i < 100; i++) {
    if (await stat(join(root, 'holder.log')).catch(() => undefined)) break;
    await delay(50);
  }
  assert.equal((await logged('holder.log'))[2], 'supervise');
  const second = boot('second.log');
  assert.equal(second.status, 1);
  await assert.rejects(stat(join(root, 'second.log')), { code: 'ENOENT' });
});

test('invoked as pf it runs the selected pf without touching HOME', async t => {
  const { root, bin, home, env, logged } = await fixture(t);
  await symlink(script, join(bin, 'pf'));
  const result = spawnSync('bash', [join(bin, 'pf'), '--json', 'version'], { env: env('pf.log'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await logged('pf.log')).slice(1),
    ['--disable-warning=ExperimentalWarning', '/opt/polyforge/bootstrap/bundle.mjs', 'run-pf', '--json', 'version']);
  await assert.rejects(stat(home), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'state/components')), { code: 'ENOENT' });
});
