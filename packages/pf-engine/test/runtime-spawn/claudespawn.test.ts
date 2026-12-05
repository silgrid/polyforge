// The Claude Code step spawner (polyforge#286 dev.29 D1c, TS-SPLIT F22). Go:
// internal/polyforge/runtime/claudespawn_test.go, claudespawn_dupenv_test.go and the claude halves of
// stepenv_test.go / spawn_equiv_test.go. No real `claude` runs: the binary is Go's shell stand-in (claudeStandIn),
// HOME points at a temp dir so $HOME/.claude is the test's own (never the operator's).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DispositionQueued, DispositionStarted, messageMarker, messageText } from '../../src/spawn/index.ts';
import {
  ClaudeNoInbox, ClaudeSpawner, ClaudeStepTools, claudeBashTimeouts, claudeInitMessageID, claudeIsolationArgs,
  claudeIsolationEnv, claudeStepEnv, claudeToolArgs, defaultSpawner, readClaudeSettingsEnv, withEnv,
} from '../../src/runtime/spawn/index.ts';
import type { Config } from '../../src/runtime/state/index.ts';
import { claudeHome, cleanup, setEnv, standIn, tempDir, testSession, tokenOpts, until, waitFile, waitGone } from './helpers.ts';

const T = { timeout: 30_000 };

/** Go's ClaudeBackgroundTools (E-8: a test-only list): tools a step must never have. */
const claudeBackgroundTools = ['Monitor', 'TaskOutput', 'TaskStop', 'KillShell', 'BashOutput', 'CronCreate', 'CronDelete',
  'CronList', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification', 'SendMessage'];

function claude(cfg: Config): ClaudeSpawner {
  return new ClaudeSpawner(cfg, tokenOpts());
}

/** Clears an ambient Bash timeout pair (a test run inside a claude step inherits the adapter's). */
function clearBashTimeoutEnv(t: TestContext): void {
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: undefined, BASH_MAX_TIMEOUT_MS: undefined });
}

test('TestClaudeBuildCmdArgvEnv: the argv golden, the env switches, no credential, resume, an invalid session id', T, async (t) => {
  await claudeHome(t);
  setEnv(t, { ANTHROPIC_AUTH_TOKEN: undefined });
  const sp = claude({ claudeBin: '/opt/claude', machineID: 'm-1', daemonSocket: '/d/daemon.sock' });
  let cmd = await sp.buildCmd({ workItemID: 'wi_1', capsuleDir: '/caps', model: 'claude-opus-5-5', harnessSession: testSession }, 'pfst_x');
  assert.deepEqual([cmd.bin, ...cmd.args], ['/opt/claude', '-p', '--safe-mode', '--setting-sources', 'user',
    '--settings', '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}',
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--input-format', 'stream-json',
    '--session-id', testSession,
    '--model', 'claude-opus-5-5',
    '--tools', ClaudeStepTools, '--allowedTools', ClaudeStepTools,
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--strict-mcp-config', '--disable-slash-commands']);
  assert.equal(cmd.cwd, '/caps');
  const argv = cmd.args.join(' ');
  for (const banned of ['--bare', '--fallback-model', '--mcp-config', '--dangerously', 'bypassPermissions', '--agents', '--system-prompt', '--add-dir', '--plugin-dir']) {
    assert.ok(!argv.includes(banned), banned);
  }
  const tools = new Set(ClaudeStepTools.split(','));
  for (const bg of claudeBackgroundTools) assert.ok(!tools.has(bg), `background tool ${bg} is in the step allowlist`);
  const want: Record<string, string> = {
    PF_WI_ID: 'wi_1', PF_DAEMON_ID: 'm-1', PF_DAEMON_SOCKET: '/d/daemon.sock', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_TASKS: 'false', CLAUDE_CODE_HARBOR_KITE: '0', PF_STEP_TOKEN: 'pfst_x',
  };
  for (const [k, v] of Object.entries(want)) assert.equal(cmd.env[k], v, k);
  assert.equal('CLAUDE_CONFIG_DIR' in cmd.env, false);
  assert.equal('ANTHROPIC_AUTH_TOKEN' in cmd.env, false);
  assert.equal('PI_CODING_AGENT_DIR' in cmd.env, false);
  // resume: --resume <uuid>, no --session-id; no model → no --model
  cmd = await sp.buildCmd({ capsuleDir: '/caps', resume: true, harnessSession: testSession }, 'pfst_x');
  const r = cmd.args.join(' ');
  assert.ok(r.includes('--resume ' + testSession) && !r.includes('--session-id') && !r.includes('--model'), r);
  assert.equal(r.split('--safe-mode').length - 1, 1);
  assert.ok(r.includes('--safe-mode --setting-sources user --settings '));
  // an invalid session id is refused (the id may come from the journal)
  await assert.rejects(sp.buildCmd({ capsuleDir: '/caps', harnessSession: '../x' }, 'pfst_x'), /runtime: claude spawn without a valid session id \("\.\.\/x"\)/);
});

test('TestClaudeStepProfileIgnoresAuthMode: one profile in every auth mode; a bad settings.json refuses, valueless', T, async (t) => {
  const secret = 'tok-SENTINEL-223';
  const ccDir = await claudeHome(t);
  await mkdir(ccDir, { recursive: true });
  const settings = join(ccDir, 'settings.json');
  const sp = claude({ harnessRoot: await tempDir(t) });
  const check = async (name: string): Promise<void> => {
    for (const resume of [false, true]) {
      const cmd = await sp.buildCmd({ capsuleDir: '/caps', resume, harnessSession: testSession }, 'pfst_x');
      assert.equal(cmd.args.indexOf('--safe-mode'), 1, `${name}: --safe-mode right after -p`);
      assert.equal(cmd.args.filter((a) => a === '--safe-mode').length, 1);
      assert.ok(!cmd.args.includes('--bare'));
      assert.ok(!(cmd.args.join(' ') + JSON.stringify(cmd.env)).includes(secret), `${name}: a settings value reached argv/env`);
    }
  };
  await check('missing settings.json');
  for (const [name, body] of [
    ['auth token', `{"env":{"ANTHROPIC_AUTH_TOKEN":"${secret}","ANTHROPIC_BASE_URL":"https://gw.example"}}`],
    ['api key', `{"env":{"ANTHROPIC_API_KEY":"${secret}"}}`],
    ['empty token values', '{"env":{"ANTHROPIC_AUTH_TOKEN":"","ANTHROPIC_API_KEY":"","ANTHROPIC_BASE_URL":"https://x"}}'],
    ['empty env block', '{"env":{}}'],
    ['no env key', '{"model":"x","permissions":{"allow":["Bash(ls)"]}}'],
  ] as const) {
    await writeFile(settings, body, { mode: 0o600 });
    await check(name);
  }
  for (const [body, frag] of [
    [`{"env":{"ANTHROPIC_AUTH_TOKEN":"${secret}"`, 'does not parse as JSON'],
    ['{"env":{"ANTHROPIC_AUTH_TOKEN":7}}', '`env` string map'],
    ['[]', '`env` string map'],
  ] as const) {
    await writeFile(settings, body);
    await assert.rejects(sp.buildCmd({ capsuleDir: '/caps', harnessSession: testSession }, 'pfst_x'), (err: Error) =>
      err.message.includes(frag) && err.message.includes(settings) && !err.message.includes(secret) && err.message.startsWith('runtime: claude spawn refused: '));
  }
  if (process.geteuid?.() !== 0) {
    await writeFile(settings, '{"env":{}}');
    await chmod(settings, 0);
    await assert.rejects(sp.buildCmd({ capsuleDir: '/caps', harnessSession: testSession }, 'pfst_x'), /unreadable/);
  }
});

test('TestClaudeTokenPrecedence (zero-credential half): no inherited ANTHROPIC_* reaches a claude step', T, async (t) => {
  await claudeHome(t);
  const vars: Record<string, string> = {};
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) vars[k] = 'junk';
  setEnv(t, vars);
  const cmd = await claude({}).buildCmd({ capsuleDir: '/c', harnessSession: testSession }, 'pfst_x');
  for (const name of Object.keys(cmd.env)) assert.ok(!name.startsWith('ANTHROPIC_'), name);
});

test('command_path unset: a claude step\'s PATH and mise directories are those of the environment the station hands the runtime', T, async (t) => {
  await claudeHome(t);
  setEnv(t, { MISE_DATA_DIR: undefined });
  const baseEnv = { ...process.env, PATH: `/fake/mise/shims:${process.env.PATH ?? ''}`, MISE_DATA_DIR: '/fake/mise', CLAUDECODE: '1' };
  const cmd = await claude({ baseEnv: () => baseEnv, stepEnv: () => ({ commandPath: '', pfDir: '', python: '', cell: 'default', cellServer: '',
    deployEnv: '', cellTargets: null, containerEngine: '' }) }).buildCmd({ capsuleDir: '/c', harnessSession: testSession }, 'pfst_x');
  assert.equal(cmd.env.PATH, baseEnv.PATH);
  assert.equal(cmd.env.MISE_DATA_DIR, '/fake/mise');
  assert.equal('CLAUDECODE' in cmd.env, false, 'the claude rule still drops the inherited marker');
});

test('TestClaudeEnvStripsInheritedClaudeCode: markers, switches and CLAUDE_CONFIG_DIR never inherited; the adapter own once', T, async (t) => {
  await claudeHome(t);
  setEnv(t, {
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0', CLAUDE_CODE_SSE_PORT: '1234',
    CLAUDE_CONFIG_DIR: '/cfg', ANTHROPIC_BASE_URL: 'http://x',
  });
  const cmd = await claude({ harnessRoot: await tempDir(t) }).buildCmd({ capsuleDir: '/c', harnessSession: testSession }, 'pfst_x');
  for (const gone of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']) {
    assert.equal(gone in cmd.env, false, gone);
  }
  assert.equal(cmd.env.HOME, process.env.HOME);
  assert.equal(cmd.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(cmd.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  assert.equal(cmd.env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS, '1');
});

test('TestClaudeBashTimeoutsInjectedWhenSettingsLacksThem: 10m / window−1m, once, an inherited copy stripped', T, async (t) => {
  clearBashTimeoutEnv(t);
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '2' });
  const ccDir = await claudeHome(t);
  await mkdir(ccDir, { recursive: true });
  const settings = join(ccDir, 'settings.json');
  const sp = claude({ harnessRoot: await tempDir(t) });
  for (const [name, body] of [
    ['no settings.json', ''],
    ['empty env block', '{"env":{}}'],
    ['token, no timeout keys', '{"env":{"ANTHROPIC_AUTH_TOKEN":"tok","BASH_MAX_OUTPUT_LENGTH":"1"}}'],
    ['near-miss key names differ', '{"env":{"BASH_DEFAULT_TIMEOUT":"5","bash_max_timeout_ms":"5"}}'],
  ] as const) {
    await rm(settings, { force: true });
    if (body !== '') await writeFile(settings, body, { mode: 0o600 });
    for (const resume of [false, true]) {
      const cmd = await sp.buildCmd({ capsuleDir: '/c', resume, harnessSession: testSession }, 'pfst_x');
      assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, '600000', name);
      assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, '1740000', name);
    }
  }
});

test('TestClaudeBashTimeoutsFollowToolWindow: max = Y−1m (half below 2m, ≥ 1ms), default 10m clamped', T, async (t) => {
  clearBashTimeoutEnv(t);
  await claudeHome(t);
  for (const [windowMs, def, max] of [
    [0, '600000', '1740000'], [-60_000, '600000', '1740000'], [30 * 60_000, '600000', '1740000'],
    [60 * 60_000, '600000', '3540000'], [20 * 60_000, '600000', '1140000'], [11 * 60_000, '600000', '600000'],
    [10 * 60_000 + 30_000, '570000', '570000'], [10 * 60_000, '540000', '540000'], [5 * 60_000, '240000', '240000'],
    [2 * 60_000, '60000', '60000'], [90_000, '45000', '45000'], [0.000001, '1', '1'],
  ] as const) {
    const cmd = await claude({ toolWindowMs: windowMs }).buildCmd({ capsuleDir: '/c', harnessSession: testSession }, 'pfst_x');
    assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, def, `window ${windowMs}`);
    assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, max, `window ${windowMs}`);
  }
});

test('TestClaudeBashTimeoutsSettingsOverrideWins: the settings key wins key by key; a default clamps to its max', T, async (t) => {
  clearBashTimeoutEnv(t);
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '2' });
  const ccDir = await claudeHome(t);
  await mkdir(ccDir, { recursive: true });
  const settings = join(ccDir, 'settings.json');
  const sp = claude({ harnessRoot: await tempDir(t), toolWindowMs: 30 * 60_000 });
  for (const [name, body, def, max] of [
    ['both keys', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000","BASH_MAX_TIMEOUT_MS":"3600000"}}', undefined, undefined],
    ['both keys, empty values', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"","BASH_MAX_TIMEOUT_MS":""}}', undefined, undefined],
    ['default only', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000"}}', undefined, '1740000'],
    ['max only, below 10m', '{"env":{"BASH_MAX_TIMEOUT_MS":"300000"}}', '300000', undefined],
    ['max only, above 10m', '{"env":{"BASH_MAX_TIMEOUT_MS":"7200000"}}', '600000', undefined],
    ['max only, not a number', '{"env":{"BASH_MAX_TIMEOUT_MS":"soon"}}', '600000', undefined],
    ['max only, zero', '{"env":{"BASH_MAX_TIMEOUT_MS":"0"}}', '600000', undefined],
  ] as const) {
    await writeFile(settings, body, { mode: 0o600 });
    const cmd = await sp.buildCmd({ capsuleDir: '/c', harnessSession: testSession }, 'pfst_x');
    assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, def, name);
    assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, max, name);
  }
});

test('stepenv TestClaudeBashDefaultEqualsMaxForDeclaredToolWindow: a declared window gives default = max', T, async (t) => {
  clearBashTimeoutEnv(t);
  await claudeHome(t);
  const cmd = await claude({ toolWindowMs: 30 * 60_000 }).buildCmd({ capsuleDir: '/c', harnessSession: testSession, toolWindowMs: 120 * 60_000 }, 'pfst_x');
  assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, '7140000');
  assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, '7140000');
  assert.equal(cmd.env.PF_TOOL_WINDOW_MS, '7200000', 'TestToolWindowEnvFollowsDeclaredWindow (claude half)');
  assert.deepEqual(claudeBashTimeouts(120 * 60_000, true), [7_140_000, 7_140_000]);
  assert.deepEqual(claudeBashTimeouts(120 * 60_000, false), [600_000, 7_140_000]);
});

test('the shared isolation profile (E8): args, env switches, withEnv replaces each added name once', T, () => {
  assert.deepEqual(claudeIsolationArgs(), ['--safe-mode', '--setting-sources', 'user', '--settings', '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}']);
  assert.deepEqual(claudeToolArgs('Read'), ['--tools', 'Read', '--allowedTools', 'Read', '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none', '--strict-mcp-config', '--disable-slash-commands']);
  assert.deepEqual(Object.keys(claudeIsolationEnv()), ['CLAUDE_CODE_HARBOR_KITE', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
  assert.deepEqual(claudeStepEnv(), { ...claudeIsolationEnv(), CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false' });
  assert.deepEqual(ClaudeNoInbox, { CLAUDE_CODE_HARBOR_KITE: '0' });
  assert.deepEqual(withEnv({ A: '1', DISABLE_AUTOUPDATER: '0', B: '2' }, { DISABLE_AUTOUPDATER: '1' }), { A: '1', B: '2', DISABLE_AUTOUPDATER: '1' });
  assert.deepEqual(Object.keys(withEnv({ A: '1', DISABLE_AUTOUPDATER: '0', B: '2' }, { DISABLE_AUTOUPDATER: '1' })), ['A', 'B', 'DISABLE_AUTOUPDATER']);
  assert.equal(claudeInitMessageID(3), 'pf-init-3');
});

test('readClaudeSettingsEnv: "" and an absent file are null; no env key is {}; a null value reads ""', T, async (t) => {
  assert.equal(await readClaudeSettingsEnv(''), null);
  const dir = await tempDir(t);
  assert.equal(await readClaudeSettingsEnv(dir), null);
  await writeFile(join(dir, 'settings.json'), '{"model":"x"}');
  assert.deepEqual(await readClaudeSettingsEnv(dir), {});
  await writeFile(join(dir, 'settings.json'), 'null');
  assert.deepEqual(await readClaudeSettingsEnv(dir), {});
  await writeFile(join(dir, 'settings.json'), '{"env":{"A":"1","B":null}}');
  assert.deepEqual(await readClaudeSettingsEnv(dir), { A: '1', B: '' });
});

// ---------------------------------------------------------------------------
// The stdin contract against Go's shell stand-in (claudeStandIn).

async function claudeStandIn(dir: string, shape: 'idle' | 'running' | 'mute' | 'dedup'): Promise<string> {
  const first = join(dir, 'first.txt');
  const msg = join(dir, 'msg-$n.txt');
  let script = '';
  if (shape === 'running') script += `echo '{"type":"system","subtype":"init"}'\n`;
  script += `IFS= read -r l1; printf '%s' "$l1" > ${first}.tmp && mv ${first}.tmp ${first}\n`;
  if (shape === 'idle') script += `echo '{"type":"result","subtype":"success","is_error":false}'\n`;
  script += `n=0\nwhile IFS= read -r l; do n=$((n+1)); printf '%s' "$l" > ${msg}.tmp && mv ${msg}.tmp ${msg}\n` +
    `id=$(printf '%s' "$l" | sed 's/.*"uuid":"\\([^"]*\\)".*/\\1/')\n`;
  if (shape !== 'mute' && shape !== 'dedup') script += `echo "{\\"type\\":\\"command_lifecycle\\",\\"command_uuid\\":\\"$id\\",\\"state\\":\\"queued\\"}"\n`;
  if (shape === 'idle') script += `echo "{\\"type\\":\\"command_lifecycle\\",\\"command_uuid\\":\\"$id\\",\\"state\\":\\"started\\"}"\n`;
  if (shape === 'dedup') script += `echo "{\\"type\\":\\"command_lifecycle\\",\\"command_uuid\\":\\"$id\\",\\"state\\":\\"completed\\"}"\n`;
  script += 'done\nexit 0\n';
  return standIn(dir, script, 'claude');
}

function userLine(raw: string): { type: string; uuid: string; role: string; content: string } {
  const m = JSON.parse(raw) as { type: string; uuid: string; message: { role: string; content: string } };
  return { type: m.type, uuid: m.uuid, role: m.message.role, content: m.message.content };
}

const signal = (ms = 5_000): AbortSignal => AbortSignal.timeout(ms);

test('TestClaudeSpawnStreamJSONPromptKeepsStdinOpen: prompt first as pf-init-<n>, stdin open, messages, teardown', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const bin = await claudeStandIn(dir, 'idle');
  let journaled = false;
  const lines: string[] = [];
  const h = await defaultSpawner({ claudeBin: bin }, tokenOpts()).spawn(new AbortController().signal, {
    capsuleDir: dir, spawnN: 3, initialPrompt: 'do the step\nline two', harness: 'claude', harnessSession: testSession,
    journal: async () => { journaled = true; }, onRecord: (l) => void lines.push(l),
  });
  cleanup(t, () => h.terminate(1_000).catch(() => {}));
  assert.ok(journaled, 'spawn journal not written');
  assert.deepEqual(userLine(await waitFile(join(dir, 'first.txt'))), { type: 'user', uuid: 'pf-init-3', role: 'user', content: 'do the step\nline two' });
  await until("the stand-in's result record reached the taps", () => lines.length >= 1 && lines[0]!.includes('"result"'));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!h.done() && h.alive(), 'the process exited after its first turn: stdin was not kept open');
  assert.equal(h.turnRunning(), false);
  const msg = { key: '2026-11-10T09:00:01Z', text: 'owner says: go on' };
  const d = await h.sendMessage(signal(), msg);
  assert.deepEqual(d, { commandID: 'pf-msg-3-1', disposition: DispositionStarted });
  const sent = userLine(await waitFile(join(dir, 'msg-1.txt')));
  assert.equal(sent.uuid, d.commandID);
  assert.equal(sent.content, messageText(msg));
  assert.ok(sent.content.includes(messageMarker(msg.key)));
  assert.equal((await h.sendMessage(signal(), { text: 'again' })).commandID, 'pf-msg-3-2');
  await h.terminate(5_000);
  await until('the process is gone after terminate', () => h.done());
  assert.equal(h.alive(), false);
  await assert.rejects(h.sendMessage(signal(), { text: 'late' }));
});

test('TestClaudeSendMessageMidTurnIsQueued: queued at once while a turn runs', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const h = await defaultSpawner({ claudeBin: await claudeStandIn(dir, 'running') }, tokenOpts()).spawn(new AbortController().signal, {
    capsuleDir: dir, spawnN: 1, initialPrompt: 'p', harness: 'claude', harnessSession: testSession, onRecord: () => {},
  });
  cleanup(t, () => h.terminate(1_000).catch(() => {}));
  await until("the stand-in's system/init opened a turn", () => h.turnRunning());
  const began = Date.now();
  const d = await h.sendMessage(signal(), { key: 'k1', text: 'while you work' });
  assert.deepEqual(d, { commandID: 'pf-msg-1-1', disposition: DispositionQueued });
  assert.ok(Date.now() - began < 3_000);
  assert.ok(userLine(await waitFile(join(dir, 'msg-1.txt'))).content.includes(messageMarker('k1')));
});

test('TestClaudeSendMessageUnacknowledgedIsBoundedByCtx: no acknowledgement within the signal is an error', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const h = await defaultSpawner({ claudeBin: await claudeStandIn(dir, 'mute') }, tokenOpts()).spawn(new AbortController().signal, {
    capsuleDir: dir, spawnN: 1, initialPrompt: 'p', harness: 'claude', harnessSession: testSession,
  });
  cleanup(t, () => h.terminate(1_000).catch(() => {}));
  await waitFile(join(dir, 'first.txt'));
  await assert.rejects(h.sendMessage(signal(300), { text: 'anyone?' }), /unacknowledged/);
});

test('TestClaudeMessageIDsAreSpawnScoped: the first message of spawn 1 and of its resume (spawn 2) differ', T, async (t) => {
  await claudeHome(t);
  const ids: string[] = [];
  for (const spawnN of [1, 2]) {
    const dir = await tempDir(t);
    const h = await defaultSpawner({ claudeBin: await claudeStandIn(dir, 'idle') }, tokenOpts()).spawn(new AbortController().signal, {
      capsuleDir: dir, spawnN, initialPrompt: 'p', harness: 'claude', harnessSession: testSession, onRecord: () => {},
    });
    cleanup(t, () => h.terminate(1_000).catch(() => {}));
    await waitFile(join(dir, 'first.txt'));
    const d = await h.sendMessage(signal(), { key: 'k', text: 'after the resume' });
    assert.equal(d.commandID, `pf-msg-${spawnN}-1`);
    assert.equal(userLine(await waitFile(join(dir, 'msg-1.txt'))).uuid, d.commandID);
    ids.push(d.commandID);
  }
  assert.notEqual(ids[0], ids[1]);
});

test('TestClaudeLoneCompletedIsNotDelivered: a lone `completed` is the dropped-message error', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const h = await defaultSpawner({ claudeBin: await claudeStandIn(dir, 'dedup') }, tokenOpts()).spawn(new AbortController().signal, {
    capsuleDir: dir, spawnN: 2, initialPrompt: 'p', harness: 'claude', harnessSession: testSession, onRecord: () => {},
  });
  cleanup(t, () => h.terminate(1_000).catch(() => {}));
  await waitFile(join(dir, 'first.txt'));
  await assert.rejects(h.sendMessage(signal(), { key: 'k', text: 'did you get this?' }), (err: Error) =>
    err.message.includes('dropped') && err.message.includes('pf-msg-2-1'));
  await waitFile(join(dir, 'msg-1.txt'));
});

test('claudespawn_dupenv TestSpawnClaudeInheritedAdapterVarNotDuplicated: the adapter switch appears once in /proc', T, async (t) => {
  await claudeHome(t);
  setEnv(t, { DISABLE_AUTOUPDATER: '0' });
  const dir = await tempDir(t);
  const bin = await standIn(dir, 'cat >/dev/null\n', 'claude');
  const h = await defaultSpawner({ claudeBin: bin, machineID: 'm-238', harnessRoot: await tempDir(t) }, tokenOpts()).spawn(new AbortController().signal, {
    workItemID: 'wi-238', capsuleDir: dir, initialPrompt: 'p', harness: 'claude', harnessSession: testSession,
  });
  cleanup(t, () => h.terminate(1_000).catch(() => {}));
  const raw = await readFile(`/proc/${h.pid()}/environ`, 'utf8');
  assert.deepEqual(raw.split('\0').filter((kv) => kv.startsWith('DISABLE_AUTOUPDATER=')), ['DISABLE_AUTOUPDATER=1']);
});

test('spawn_equiv TestSpawnJournalFailureTearsDown (claude): stdin closed before the group kill', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const marker = join(dir, 'eof');
  const ready = join(dir, 'ready');
  const bin = await standIn(dir, `trap '' TERM\n: > ${ready}\ncat >/dev/null\necho eof > ${marker}\n`, 'claude');
  let pid = 0;
  const opts = tokenOpts();
  await assert.rejects(defaultSpawner({ claudeBin: bin }, opts).spawn(new AbortController().signal, {
    capsuleDir: dir, initialPrompt: 'p', harness: 'claude', harnessSession: testSession,
    journal: async (p) => {
      pid = p;
      await until('the trap is set', async () => (await readFile(ready).catch(() => null)) !== null, 5_000);
      throw new Error('journal down');
    },
  }), /spawn journal failed \(process torn down\): journal down/);
  await waitGone(pid);
  assert.equal(await readFile(marker, 'utf8'), 'eof\n', 'claude stdin was not closed before the teardown');
  assert.equal(opts.tokens.size(), 0);
});

test('spawn_equiv TestSpawnPromptFailureCarriesStderr (claude)', T, async (t) => {
  await claudeHome(t);
  const dir = await tempDir(t);
  const bin = await standIn(dir, 'exec 0<&-\necho stand-in-died-at-startup >&2\nexit 3\n', 'claude');
  let pid = 0;
  await assert.rejects(defaultSpawner({ claudeBin: bin }, tokenOpts()).spawn(new AbortController().signal, {
    capsuleDir: dir, initialPrompt: 'x'.repeat(1 << 20), harness: 'claude', harnessSession: testSession, journal: async (p) => { pid = p; },
  }), /initial prompt injection failed \(process torn down\).*harness stderr: stand-in-died-at-startup/s);
  await waitGone(pid);
});
