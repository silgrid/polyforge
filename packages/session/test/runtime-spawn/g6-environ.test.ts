import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { daemonEnvAllowed, isStepEnvPfName } from '../../src/runtime/proc/index.ts';
import { claudeHome, cleanup, fakepiWrapper, procEnviron, setEnv, tempDir, until, waitGone } from './helpers.ts';
import { filesContaining, gateCapsule, launchStep } from './gates.ts';

const T = { timeout: 120_000 };

for (const binary of ['script', 'fakepi', 'fakeclaude']) test(`the ${binary} agent environ carries its token and no station password or key; the token never reaches disk or git`, T, async (t) => {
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
  const c = await gateCapsule(t, wi, { actions: [{ do: 'envelope', id: 'build', end_turn: true }] });
  const harness = binary === 'fakeclaude' ? 'claude' : 'pi';
  const executable = binary === 'script' ? undefined : await fakepiWrapper(await tempDir(t), c.plans, harness);
  if (harness === 'claude') await claudeHome(t);
  execFileSync('git', ['init', '-q', c.dir]);
  const data = await tempDir(t, 'D1c-g6-data-');
  const h = await launchStep(c.dir, wi, data, 'm-g6', harness, [aihubKey, pushCred], undefined, undefined, executable);
  cleanup(t, h.stop);
  const environ = await procEnviron(h.pid);
  const claudeFlags: Record<string, string> = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_HARBOR_KITE: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false',
    DISABLE_AUTOUPDATER: '1', BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1740000' };
  if (harness === 'claude') for (const [name, value] of Object.entries(claudeFlags)) assert.equal(environ[name], value, name);
  const token = environ.PF_STEP_TOKEN!;
  assert.match(token, /^pfst_[A-Za-z0-9_-]{43}$/, 'the agent carries a step token');
  assert.deepEqual(h.tokens.resolve('Bearer ' + token), { cell: 'default', wi, step: 'build', round: 1, spawnN: 1, kind: 'step' });
  assert.equal('PF_STATION_PASSWORD' in environ, false, 'the station password reached the agent');
  const secretValues = [aihubKey, pushCred, `fake-password-${tag}`, `fake-anthropic-${tag}`, `fake-anthropic-token-${tag}`,
    `fake-openai-${tag}`, `fake-npm-${tag}`, `fake-claude-${tag}`];
  for (const [name, value] of Object.entries(environ)) {
    assert.equal(secretValues.includes(value), false, `a key's value reached the agent under ${name}`);
    if (harness === 'claude' && Object.hasOwn(claudeFlags, name)) {
      assert.equal(value, claudeFlags[name]);
      continue;
    }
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
  h.stop();
  await h.exit;
  await waitGone(h.pid);
  await until('the token was revoked with the process', () => h.tokens.resolve('Bearer ' + token) === null);
  execFileSync('git', ['-C', c.dir, 'add', '-A']);
  execFileSync('git', ['-C', c.dir, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=g6', '-c', 'user.email=g6@example.invalid',
    'commit', '-q', '-m', 'g6 capsule']);

  assert.deepEqual(await filesContaining(c.dir, token), [], 'the token is on the capsule disk');
  assert.deepEqual(await filesContaining(data, token), [], 'the token is under the data dir');
  assert.deepEqual(await filesContaining(c.plans, token), [], 'the token is beside the plan');
  const log = execFileSync('git', ['-C', c.dir, 'log', '-p', '--all'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  assert.ok(log.includes('spawn-journal.jsonl'), 'the capsule history carries the journal (the scan reads real content)');
  assert.equal(log.includes(token), false, 'the token is in the capsule git history');
  assert.ok(h.tokens.digests().every((d) => !d.includes(token)));
});
