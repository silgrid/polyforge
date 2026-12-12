// A step's access at its derivation (polyforge#286 dev.31 AUTH-STEP-RUN; auth-model §2.3): the spawner compiles
// Params.access for its harness with packages/session/src/access compileStep — Claude: the rules merged into the step's
// own `--settings` and the web tools appended to `--tools`/`--allowedTools`; pi: PF_STEP_ACCESS (the step guard's
// input) among the step environment's additions, a name the allow-list admits. An undeclared step's argv and
// environment stay byte for byte (claudespawn.test.ts / spawn.test.ts pin them; the undefined cases here re-check
// them against the access path).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionGlobs, compileStep } from '../../src/access/index.ts';
import { isStepEnvPfName, stepEnv } from '../../src/runtime/proc/index.ts';
import { ClaudeSpawner, ClaudeStepTools, PiSpawner, claudeIsolationSettings } from '../../src/runtime/spawn/index.ts';
import type { Params } from '../../src/spawn/index.ts';
import { claudeHome, testSession, tokenOpts } from './helpers.ts';

const T = { timeout: 30_000 };

const settingsOf = (args: string[]): string => args[args.indexOf('--settings') + 1]!;
const toolsOf = (args: string[]): [string, string] => [args[args.indexOf('--tools') + 1]!, args[args.indexOf('--allowedTools') + 1]!];

test('claude step: access merges into --settings and the tool surface; undeclared and all-default stay byte for byte', T, async (t) => {
  await claudeHome(t);
  const sp = new ClaudeSpawner({ claudeBin: '/opt/claude' }, tokenOpts());
  const p: Params = { workItemID: 'wi_a', capsuleDir: '/data/caps/wi_a', harnessSession: testSession };
  const plain = await sp.buildCmd(p, 'pfst_x');
  for (const access of [undefined, {}, { files: 'any', network: 'off', deny: [] }] as const) {
    const cmd = await sp.buildCmd({ ...p, access }, 'pfst_x');
    assert.deepEqual(cmd.args, plain.args, JSON.stringify(access));
    assert.equal('PF_STEP_ACCESS' in cmd.env, false);
  }
  assert.equal(settingsOf(plain.args), claudeIsolationSettings);

  const ro = await sp.buildCmd({ ...p, access: { files: 'read-only', deny: ['push', 'cmd:docker push *'] } }, 'pfst_x');
  assert.deepEqual(JSON.parse(settingsOf(ro.args)), {
    enabledPlugins: { 'cc-plugin-agents-md@builtin': false },
    permissions: { deny: ['Edit(//data/caps/wi_a/repos/**)', ...actionGlobs.push.map((g) => `Bash(${g})`), 'Bash(docker push *)'] },
  });
  assert.deepEqual(toolsOf(ro.args), [ClaudeStepTools, ClaudeStepTools], 'read-only keeps Write for artifacts/');
  // every other argument where it was: only the --settings value differs
  assert.deepEqual(ro.args.map((a, i) => (i === ro.args.indexOf('--settings') + 1 ? '' : a)),
    plain.args.map((a, i) => (i === plain.args.indexOf('--settings') + 1 ? '' : a)));
  assert.equal('PF_STEP_ACCESS' in ro.env, false, 'a claude step carries its access in argv, not in the environment');

  const ws = await sp.buildCmd({ ...p, access: { files: 'workspace', network: 'open' } }, 'pfst_x');
  assert.equal(settingsOf(ws.args),
    '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false},"permissions":{"blockWritesOutsideWorkingDirectories":true}}');
  const web = ClaudeStepTools + ',WebFetch,WebSearch';
  assert.deepEqual(toolsOf(ws.args), [web, web]);
  assert.deepEqual(ws.args.slice(ws.args.indexOf('--permission-mode'), ws.args.indexOf('--permission-mode') + 4),
    ['--permission-mode', 'dontAsk', '--permission-prompts', 'none'], 'unattended: deny under dontAsk, no prompt');
});

test('pi step: PF_STEP_ACCESS is the compiled policy; undeclared or nothing to enforce sets none; the allow-list admits it', T, async () => {
  const sp = new PiSpawner({ piBin: '/nonexistent-pi' }, tokenOpts());
  const p: Params = { workItemID: 'wi_a', capsuleDir: '/data/caps/wi_a' };
  const plain = await sp.buildCmd(p, 'pfst_x');
  for (const access of [undefined, {}, { network: 'open' }, { files: 'any', network: 'off', deny: [] }] as const) {
    const cmd = await sp.buildCmd({ ...p, access }, 'pfst_x');
    assert.deepEqual(cmd.args, plain.args, JSON.stringify(access));
    assert.deepEqual(cmd.env, plain.env, JSON.stringify(access));
  }
  const access = { files: 'read-only', network: 'open', deny: ['cmd:git push *'] } as const;
  const cmd = await sp.buildCmd({ ...p, access }, 'pfst_x');
  assert.deepEqual(cmd.args, plain.args, 'a pi step carries its access in the environment only');
  assert.equal(cmd.env.PF_STEP_ACCESS, compileStep(access, 'pi', { capsuleDir: '/data/caps/wi_a' }).env);
  assert.deepEqual(JSON.parse(cmd.env.PF_STEP_ACCESS!), {
    version: 1, actionsVersion: 1, files: 'read-only', writeRoots: null, readOnlyRoots: ['/data/caps/wi_a/repos'],
    deny: [{ action: 'cmd:git push *', globs: ['git push *'] }],
  });
  assert.equal(isStepEnvPfName('PF_STEP_ACCESS'), true);
  // a station's own copy never reaches a step: the base's PF_* are stripped, only the spawner's addition passes
  assert.deepEqual(stepEnv({ base: { PF_STEP_ACCESS: 'spoofed' }, additions: {}, secrets: [] }), {});
});

test('a capsule path the rules cannot carry refuses the derivation (never a silently unenforced access)', T, async (t) => {
  await claudeHome(t);
  const claude = new ClaudeSpawner({ claudeBin: '/opt/claude' }, tokenOpts());
  await assert.rejects(claude.buildCmd({ capsuleDir: '/data/caps(1)/wi', harnessSession: testSession, access: { files: 'read-only' } }, 'pfst_x'),
    /capsuleDir holds a glob or rule metacharacter/);
  const pi = new PiSpawner({ piBin: '/nonexistent-pi' }, tokenOpts());
  await assert.rejects(pi.buildCmd({ capsuleDir: '/data/caps*/wi', access: { files: 'workspace' } }, 'pfst_x'),
    /capsuleDir holds a glob or rule metacharacter/);
});
