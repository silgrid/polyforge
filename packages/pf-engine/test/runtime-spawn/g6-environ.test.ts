// Gate G6 through the real spawner (polyforge#286 dev.29 D1c; TS-SPLIT §4): the production PiSpawner derives the Go
// test double test/fakepi (--pi-bin) under a faked station environment. /proc/<pid>/environ of the live agent must
// carry its PF_STEP_TOKEN — a live token of exactly this dispatch — and no station password, no key, no value of a
// configured secret. The token stays in memory: after a whole round trip (prompt, the fake's own logs and session,
// the journal line, the step agent directory, the compile cache) neither the disk nor the capsule's `git log -p`
// holds it, and the registry keeps only its digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { daemonEnvAllowed, isStepEnvPfName } from '../../src/runtime/proc/index.ts';
import { PiSpawner } from '../../src/runtime/spawn/index.ts';
import { cleanup, fakepiWrapper, procEnviron, setEnv, tempDir, tokenOpts, until, waitGone } from './helpers.ts';
import { filesContaining, gateCapsule, journalTo } from './gates.ts';

const T = { timeout: 120_000 };

test('G6: the agent environ carries its token and no station password or key; the token never reaches disk or git', T, async (t) => {
  const tag = `g6-${process.pid}-${Date.now()}`;
  const aihubKey = `fake-aihub-${tag}`;
  const pushCred = `fake-push-${tag}`;
  // the station's own environment: its password, provider and aihub keys, a renamed copy of a configured secret
  setEnv(t, {
    PF_STATION_PASSWORD: `fake-password-${tag}`, PF_STATION_WORKSPACE: '/workspace', PF_API_KEY: aihubKey,
    POLYFORGE_API_KEY: aihubKey, AIHUB_API_KEY: aihubKey, ANTHROPIC_API_KEY: `fake-anthropic-${tag}`,
    ANTHROPIC_AUTH_TOKEN: `fake-anthropic-token-${tag}`, OPENAI_API_KEY: `fake-openai-${tag}`, GITHUB_TOKEN: pushCred,
    NPM_TOKEN: `fake-npm-${tag}`, CLAUDE_CODE_OAUTH_TOKEN: `fake-claude-${tag}`, LC_SMUGGLE: aihubKey, http_proxy: pushCred,
  });
  const wi = `wi_g6_${process.pid}`;
  const c = await gateCapsule(t, wi);
  execFileSync('git', ['init', '-q', c.dir]);
  const data = await tempDir(t, 'D1c-g6-data-');
  const opts = tokenOpts('default');
  const sp = new PiSpawner({
    piBin: await fakepiWrapper(await tempDir(t), c.plans), machineID: 'm-g6', daemonSocket: join(data, 'daemon.sock'),
    dataDir: data, harnessRoot: data, operatorAgentDir: await tempDir(t), envSecrets: [aihubKey, pushCred],
  }, opts);
  const h = await sp.spawn(new AbortController().signal, {
    workItemID: wi, capsuleDir: c.dir, sessionHandle: 'fp', spawnN: 1, stepID: 'build', round: 1,
    initialPrompt: 'begin the step', journal: journalTo(c, 'build', 1, 'pi'),
  });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));

  const environ = await procEnviron(h.pid());
  const token = environ.PF_STEP_TOKEN!;
  assert.match(token, /^pfst_[A-Za-z0-9_-]{43}$/, 'the agent carries a step token');
  assert.deepEqual(opts.tokens.resolve('Bearer ' + token), { cell: 'default', wi, step: 'build', round: 1, spawnN: 1, kind: 'step' });
  assert.equal('PF_STATION_PASSWORD' in environ, false, 'the station password reached the agent');
  const secretValues = [aihubKey, pushCred, `fake-password-${tag}`, `fake-anthropic-${tag}`, `fake-anthropic-token-${tag}`,
    `fake-openai-${tag}`, `fake-npm-${tag}`, `fake-claude-${tag}`];
  for (const [name, value] of Object.entries(environ)) {
    assert.equal(secretValues.includes(value), false, `a key's value reached the agent under ${name}`);
    // FAKEPI_PLANS / FAKEPI_TEST_PID: the test's wrapper sets them itself, after the station's environment
    const ok = name.startsWith('PF_') || name.startsWith('POLYFORGE_') ? isStepEnvPfName(name)
      : daemonEnvAllowed(name) || ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'NODE_COMPILE_CACHE',
        'FAKEPI_PLANS', 'FAKEPI_TEST_PID'].includes(name);
    assert.ok(ok, `${name} reached the agent`);
    assert.equal(/^(ANTHROPIC_|AIHUB_|CLAUDE_CODE_|OPENAI_)|KEY$|SECRET$|PASSWORD|PASSWD/.test(name), false, name);
    if (name !== 'PF_STEP_TOKEN') assert.equal(/TOKEN$/.test(name), false, name);
  }

  // a whole round trip: the fake takes the prompt and settles, writing its logs and session
  await until('fakepi journaled the prompt', async () => (await filesContaining(join(c.dir, 'logs'), 'begin the step')).length > 0
    || (await filesContaining(c.dir, '"prompt"')).length > 0, 20_000);
  await h.terminate(5_000);
  await waitGone(h.pid());
  await until('the token was revoked with the process', () => opts.tokens.resolve('Bearer ' + token) === null);
  execFileSync('git', ['-C', c.dir, 'add', '-A']);
  execFileSync('git', ['-C', c.dir, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=g6', '-c', 'user.email=g6@example.invalid',
    'commit', '-q', '-m', 'g6 capsule']);

  assert.deepEqual(await filesContaining(c.dir, token), [], 'the token is on the capsule disk');
  assert.deepEqual(await filesContaining(data, token), [], 'the token is under the data dir');
  assert.deepEqual(await filesContaining(c.plans, token), [], 'the token is beside the plan');
  const log = execFileSync('git', ['-C', c.dir, 'log', '-p', '--all'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  assert.ok(log.includes('spawn-journal.jsonl'), 'the capsule history carries the journal (the scan reads real content)');
  assert.equal(log.includes(token), false, 'the token is in the capsule git history');
  assert.ok(opts.tokens.digests().every((d) => !d.includes(token)));
});
