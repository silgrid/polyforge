import { harnessFacts } from '@polyforge/contract';
import { claudeIsolationEnv } from '@polyforge/contract/host';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCandidate } from '../../src/harness/index.ts';
import type { protocol } from '@polyforge/contract/host';
import { procEnviron } from '../../src/runtime/proc/procinfo_linux.ts';
import { daemonEnvAllowed } from '../../src/runtime/proc/env.ts';
import { isStepEnvPfName } from '../../src/runtime/proc/stepenv.ts';
import { claudeIsolationArgs, claudeToolArgs } from '../../src/runtime/spawn/index.ts';
import { TokenRegistry } from '@polyforge/identity';
import {
  ExecRunner, RunFailure, StuckError, TaskClaudeTools, TaskPiTools, resolveBin, type ExecRunnerOptions, type RunExitFacts, type RunSpec,
} from '../../src/task/index.ts';
import { classifyExitFacts } from '../../src/exit-cause.ts';
import { sleep, tempDir, type TestContext } from './helpers.ts';
import { claudeHome } from '../runtime-spawn/helpers.ts';

const opts = { timeout: 60_000 };
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

async function script(t: TestContext, name: string, body: string): Promise<string> {
  const dir = await tempDir(t, 'E8-bin-');
  const bin = join(dir, name);
  await writeFile(bin, '#!/bin/sh\n' + body);
  await chmod(bin, 0o755);
  return bin;
}

function runner(o: Partial<ExecRunnerOptions> = {}): ExecRunner {
  return new ExecRunner({
    piBin: '', claudeConfigDir: '', state: '/nonexistent-test-state', piAgentDir: '', daemonID: 'd', socketPath: '', hub: 'default',
    tokens: new TokenRegistry(), baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/h' }), ...o,
  });
}

async function fakePi(t: TestContext, body: string, o: Partial<ExecRunnerOptions> = {}): Promise<ExecRunner> {
  return runner({ piBin: await script(t, 'pi', body), ...o });
}

async function piSpec(t: TestContext, max: number, extra: Partial<RunSpec> = {}): Promise<RunSpec> {
  return {
    candidate: parseCandidate('pi:m'), prompt: 'hi', maxTokens: max, taskID: 'task_0123456789abcdef', attempt: 1,
    workDir: await tempDir(t), scratchTaskDir: '', scratchRawDir: '', limits: {}, ...extra,
  };
}

function containsSeq(args: readonly string[], ...seq: string[]): boolean {
  for (let i = 0; i + seq.length <= args.length; i++) if (seq.every((s, j) => args[i + j] === s)) return true;
  return false;
}

const never = new AbortController().signal;

test('TestExecRunnerCompletes', opts, async (t) => {
  const r = await fakePi(t, `cat >/dev/null
echo '{"type":"turn_start"}'
echo '{"type":"message_update","usage":{"input":10,"output":2,"cacheRead":900,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
`);
  const progress: number[] = [];
  const { result, err, rows } = await r.run(never, await piSpec(t, 1000), (n) => progress.push(n));
  assert.deepEqual(rows?.map(row => row.kind === 'message' && [row.message.role, row.message.text]),
    [['user', 'hi'], ['assistant', 'done']]);
  assert.equal(err, null);
  assert.deepEqual(result, { report: 'done', tokens: 12, tokenCapped: false });
  assert.equal(progress.at(-1), 12);
});

test('TestExecRunnerTokenKill', opts, async (t) => {
  const r = await fakePi(t, `cat >/dev/null
echo '{"type":"message_update","usage":{"input":400,"output":100,"cacheRead":9000,"cacheWrite":0}}'
sleep 30
`);
  const start = Date.now();
  const { result, err } = await r.run(never, await piSpec(t, 100));
  assert.equal(err, null);
  assert.equal(result.tokenCapped, true);
  assert.ok(Date.now() - start < 10_000, 'the token cap did not kill the process promptly');
});

test('TestExecRunnerNoUsageAndFailure', opts, async (t) => {
  let r = await fakePi(t, 'cat >/dev/null\necho hello\n');
  let out = await r.run(never, await piSpec(t, 100));
  assert.equal(out.err?.message, 'pi:m reported no token usage, so the task cannot be measured');
  r = await fakePi(t, 'cat >/dev/null\necho boom >&2\nexit 3\n');
  out = await r.run(never, await piSpec(t, 100));
  assert.equal(out.err?.message, `${r.options.piBin} failed: exit status 3: boom`);
  r = runner({ piBin: '/nonexistent/E8-pi' });
  out = await r.run(never, await piSpec(t, 100));
  assert.equal(out.err?.message, 'cannot start /nonexistent/E8-pi: no such file or directory');
  r = runner({ piBin: 'E8-no-such-pi' });
  out = await r.run(never, await piSpec(t, 100));
  assert.equal(out.err?.message, 'cannot start E8-no-such-pi: not found on PATH');
  out = await r.run(never, { ...await piSpec(t, 100), candidate: { harness: 'opencode', model: 'm', effort: '' } });
  assert.equal(out.err?.message, 'candidate opencode:m cannot report token usage, so a task cannot start on it');
});

test('a task refuses ACP protocols and never falls back to Pi or reuses session decoding', opts, async t => {
  const marker = join(await tempDir(t), 'ran');
  const r = await fakePi(t, `echo ran > '${marker}'\n`);
  const acp = await r.run(never, { ...await piSpec(t, 100), candidate: { harness: 'acp', model: 'm', effort: '' } });
  assert.match(acp.err?.message ?? '', /task does not support acp: ACP session decoding is not reused for tasks/);
  for (const harness of ['agy', 'antigravity']) {
    const out = await r.run(never, { ...await piSpec(t, 100), candidate: { harness, model: 'm', effort: '' } });
    assert.match(out.err?.message ?? '', harness === 'antigravity' ? /Antigravity does not support task/ : /cannot report token usage/);
  }
  assert.equal(existsSync(marker), false);
  await assert.rejects(r.innerArgv({ harness: 'acp', model: 'm', effort: '' }), /task does not support acp/);
});

test('a failed run is classified by the step classifier the station binds: 503/429 transient, an unknown model model-class', opts, async (t) => {
  const classify = (rules: { transient: RegExp[] | null; model: RegExp[] | null } | null) =>
    (f: RunExitFacts): string => classifyExitFacts(f, rules);
  const cases: [body: string, cause: string][] = [
    ['cat >/dev/null\necho \'503 {"error":"Service Temporarily Unavailable"}\' >&2\nexit 1\n', 'upstream_transient'],
    ['cat >/dev/null\necho \'429 Too Many Requests\' >&2\nexit 1\n', 'rate_limited'],
    ['cat >/dev/null\necho \'unknown model prov/xyz\' >&2\nexit 1\n', 'exit_model_class'],
    ['cat >/dev/null\necho boom >&2\nexit 3\n', 'exit_other'],
  ];
  for (const [body, cause] of cases) {
    const r = await fakePi(t, body, { classify: classify(null) });
    const out = await r.run(never, await piSpec(t, 100));
    assert.ok(out.err instanceof RunFailure, `${cause}: ${String(out.err)}`);
    assert.equal((out.err as RunFailure).failureCause, cause, body);
  }
  const r = await fakePi(t, 'cat >/dev/null\necho \'gateway hiccup E777\' >&2\nexit 1\n', { classify: classify({ transient: [/E777/], model: null }) });
  const out = await r.run(never, await piSpec(t, 100));
  assert.equal((out.err as RunFailure).failureCause, 'upstream_transient');
  const bare = await fakePi(t, 'cat >/dev/null\necho \'503 Service Temporarily Unavailable\' >&2\nexit 1\n');
  assert.equal(((await bare.run(never, await piSpec(t, 100))).err as RunFailure).failureCause, '');
});

test('TestExecRunnerHarnessToolAllowlist', opts, async () => {
  const r = runner();
  const pia = await r.innerArgv(parseCandidate('pi:m'));
  assert.ok(containsSeq(pia, '--tools', TaskPiTools), pia.join(' '));
  assert.deepEqual(pia.slice(1), ['-p', '--mode', 'json', '--no-session', '--tools', TaskPiTools, '--model', 'm']);
  const ca = await r.innerArgv(parseCandidate('claude:m'));
  assert.ok(containsSeq(ca, '--tools', TaskClaudeTools) && containsSeq(ca, '--allowedTools', TaskClaudeTools), ca.join(' '));
  for (const banned of ['bypassPermissions', '--dangerously-skip-permissions', 'Edit', 'Write']) {
    for (const a of ca) assert.ok(!a.includes(banned), `${banned} in ${ca.join(' ')}`);
  }
  assert.ok(containsSeq(await r.innerArgv(parseCandidate('pi:m:high')), '--thinking', 'high'));
  assert.ok(containsSeq(await r.innerArgv(parseCandidate('claude:m:low')), '--effort', 'low'));
});

test('TestTaskEnvStripsMarkersAndCredentials', opts, async (t) => {
  const r = runner({
    daemonID: 'd', socketPath: '/sock', piAgentDir: '/step-agent',
    baseEnv: () => ({
      PF_WI_ID: 'x', PF_DAEMON_ID: 'other', AIHUB_KEY: 's', ANTHROPIC_API_KEY: 's', PI_CODING_AGENT_DIR: '/inherited-agent',
      CLAUDE_CONFIG_DIR: '/h/.claude', PATH: '/bin', HOME: '/h',
    }),
  });
  const cmd = await r.command({ ...await piSpec(t, 1), taskID: 'task_1' }, 'pftk_fake');
  const j = Object.entries(cmd.env).map(([k, v]) => `${k}=${v}`).join('\n');
  for (const bad of ['PF_WI_ID', 'PF_DAEMON_ID=other', 'AIHUB_KEY', 'ANTHROPIC_API_KEY', 'PI_CODING_AGENT_DIR=/inherited-agent', 'CLAUDE_CONFIG_DIR']) {
    assert.ok(!j.includes(bad), `env leaks ${bad}`);
  }
  for (const want of ['PATH=/bin', 'HOME=/h', 'PF_TASK_ID=task_1', 'PF_DAEMON_ID=d', 'PF_DAEMON_SOCKET=/sock', 'PI_CODING_AGENT_DIR=/step-agent', 'PF_TASK_TOKEN=pftk_fake']) {
    assert.ok(j.split('\n').includes(want), `env misses ${want}`);
  }
});

test('设置 › Harness › 环境变量: a pi task carries the owner\'s Pi variables under polyforge\'s own; a claude task none', opts, async (t) => {
  await claudeHome(t);
  const r = runner({ piAgentDir: '/step-agent', socketPath: '/sock',
    piEnv: () => ({ OWN_FLAG: 'on', PI_CODING_AGENT_DIR: '/spoofed', PF_TASK_TOKEN: 'spoofed', 'BAD-NAME': 'x' }) });
  const piCmd = await r.command({ ...await piSpec(t, 1), taskID: 'task_1' }, 'pftk_fake');
  assert.equal(piCmd.env.OWN_FLAG, 'on');
  assert.equal(piCmd.env.PI_CODING_AGENT_DIR, '/step-agent');
  assert.equal(piCmd.env.PF_TASK_TOKEN, 'pftk_fake');
  assert.equal('BAD-NAME' in piCmd.env, false);
  const claudeCmd = await r.command({ ...await piSpec(t, 1), candidate: parseCandidate('claude:m'), taskID: 'task_2' }, 'pftk_fake');
  assert.equal('OWN_FLAG' in claudeCmd.env, false);
});

test('TestResolveBinFollowsLookPathAndSymlinks', opts, async (t) => {
  const root = await tempDir(t);
  const real = join(root, 'releases', '1.2.3', 'claude');
  await mkdir(dirname(real), { recursive: true });
  await writeFile(real, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const link = join(root, 'bin', 'claude');
  await mkdir(dirname(link), { recursive: true });
  await symlink(real, link);
  const path = dirname(link) + delimiter + (process.env.PATH ?? '');
  assert.equal(await resolveBin('claude', path), real);
  assert.equal(await resolveBin(link, path), real);
  assert.equal(await resolveBin(real, path), real);
  assert.equal(await resolveBin('/nonexistent/w53-nope', path), '/nonexistent/w53-nope');
  const r = runner({ claudeBin: () => 'claude', baseEnv: () => ({ PATH: path }) });
  assert.equal(await r.bin('claude'), real);
});

test('TestExecRunnerFeedsContext', opts, async (t) => {
  const r = await fakePi(t, `cat >/dev/null
echo '{"type":"turn_start"}'
echo '{"type":"message_update","usage":{"input":10,"output":2,"cacheRead":900,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"m1","stopReason":"toolUse","content":[],"usage":{"input":1000,"output":200,"cacheRead":3000,"cacheWrite":0}}}'
`);
  const seen: (protocol.ContextUsage | null)[] = [];
  const { err } = await r.run(never, { ...await piSpec(t, 100_000), onContext: (u) => seen.push(u) });
  assert.equal(err, null);
  assert.ok(seen.length > 0);
  const last = seen.at(-1)!;
  assert.equal(last.tokens, 4200);
  assert.equal(last.model, 'openai/m1');
  assert.ok(last.as_of);
  assert.equal(last.window ?? null, null);
  assert.equal(last.percent ?? null, null);
});

test('TestW72ExecRunnerSilentModelIsJudgedStuck', opts, async (t) => {
  const r = await fakePi(t, 'cat >/dev/null\nsleep 30\n');
  const start = Date.now();
  const { err } = await r.run(AbortSignal.timeout(10_000), { ...await piSpec(t, 100_000), limits: { silenceMs: 300 } });
  assert.ok(err instanceof StuckError, String(err));
  assert.equal(err.stuckCause, 'harness_silent');
  assert.ok(err.evidence.includes('no work-class signal'), err.evidence);
  assert.ok(Date.now() - start < 3_000, `the silence verdict must kill promptly (took ${Date.now() - start} ms)`);
});

test('TestW72ExecRunnerWaitingModelIsJudgedHung', opts, async (t) => {
  const r = await fakePi(t, 'cat >/dev/null\necho \'{"type":"turn_start"}\'\nsleep 30\n');
  const { err } = await r.run(AbortSignal.timeout(10_000), { ...await piSpec(t, 100_000), limits: { silenceMs: 300 } });
  assert.ok(err instanceof StuckError && err.stuckCause === 'model_hung', String(err));
});

test('the caller\'s signal ends the run (wall budget / cancel): no error, the report so far', opts, async (t) => {
  const r = await fakePi(t, `cat >/dev/null
echo '{"type":"message_update","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}'
sleep 30
`);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort('cancel'), 300);
  const start = Date.now();
  const { result, err } = await r.run(ctl.signal, await piSpec(t, 100_000));
  assert.equal(err, null);
  assert.equal(result.tokenCapped, false);
  assert.equal(result.tokens, 2);
  assert.ok(Date.now() - start < 8_000);
});

test('TestW121TaskScratchEnv', opts, async (t) => {
  const r = runner({ piBin: '/bin/true', daemonID: 'm-w121', socketPath: '/nonexistent.sock' });
  const spec = {
    ...await piSpec(t, 1), scratchTaskDir: '/ws/scratch/tasks/task_0123456789abcdef',
    scratchRawDir: '/ws/scratch/raw/2026-11-18-000000-task_0123456789abcdef-1a2b3c4d',
  };
  const cmd = await r.command(spec, 'pftk_x');
  assert.equal(cmd.env.PF_SCRATCH_DIR, spec.scratchTaskDir);
  assert.equal(cmd.env.PF_SCRATCH_RAW_DIR, spec.scratchRawDir);
  const none = await r.command(await piSpec(t, 1), 'pftk_x');
  assert.ok(!('PF_SCRATCH_DIR' in none.env) && !('PF_SCRATCH_RAW_DIR' in none.env));
  const inherited = runner({ baseEnv: () => ({ PATH: '/bin', PF_SCRATCH_DIR: '/stale' }) });
  assert.ok(!('PF_SCRATCH_DIR' in (await inherited.command(await piSpec(t, 1), 'pftk_x')).env));
});


interface Recording { argv: string[]; env: string[]; init: Record<string, unknown>; file: string; claude_code_version: string }

async function loadRecordings(): Promise<Recording[]> {
  const dir = join(repoRoot, 'conformance/corpus/dev28/go-testdata/task/testdata/claude-task-init');
  const out: Recording[] = [];
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()) {
    out.push({ ...JSON.parse(await readFile(join(dir, f), 'utf8')), file: f });
  }
  return out;
}

function profile(cmd: { args: string[]; env: Record<string, string> }): { argv: string[]; env: string[] } {
  const env = Object.entries(cmd.env).filter(([k]) => k.startsWith('CLAUDE_CODE_') || k === 'DISABLE_AUTOUPDATER').map(([k, v]) => `${k}=${v}`).sort();
  return { argv: ['claude', ...cmd.args], env };
}

function toolSurfaceDiff(initTools: string[], declared: string): { missing: string[]; extra: string[] } {
  const got = new Map<string, number>();
  for (let n of initTools) {
    if (n === 'Task') n = 'Agent';
    got.set(n, (got.get(n) ?? 0) + 1);
  }
  const missing: string[] = [];
  const extra: string[] = [];
  for (const n of declared === '' ? [] : declared.split(',')) {
    const c = got.get(n) ?? 0;
    if (c === 0) missing.push(n);
    else if (c > 1) extra.push(n);
    got.delete(n);
  }
  extra.push(...got.keys());
  return { missing: missing.sort(), extra: extra.sort() };
}

function contextFindings(init: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const p of (init.plugins as { name?: string; source?: string }[] | null) ?? []) {
    if (p.name === 'cc-plugin-agents-md' || (p.source ?? '').startsWith('cc-plugin-agents-md@')) out.push(`plugin ${p.source}`);
  }
  for (const k of ['skills', 'slash_commands', 'mcp_servers', 'additional_directories']) {
    if (((init[k] as unknown[] | null) ?? []).length > 0) out.push(k);
  }
  const mem = JSON.stringify(init.memory_paths ?? null);
  if (mem !== 'null' && mem !== '{}') out.push('auto-memory paths ' + mem);
  if (init.messaging_socket_path) out.push('a cross-session messaging inbox');
  return out;
}

test('TestClaudeTaskInitToolsEqualDeclared (the standard profile; the read-only rows are cut, E-4)', opts, async (t) => {
  await claudeHome(t);
  const recs = await loadRecordings();
  for (const mode of [
    { name: 'token mode', settings: '{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL-SENTINEL-438","ANTHROPIC_BASE_URL":"https://gw.example"}}' },
    { name: 'OAuth mode', settings: '{"env":{}}' },
    { name: 'no settings.json', settings: '' },
  ]) {
    const ccDir = join(await tempDir(t), '.claude');
    if (mode.settings !== '') {
      await mkdir(ccDir, { recursive: true });
      await writeFile(join(ccDir, 'settings.json'), mode.settings, { mode: 0o600 });
    }
    const r = runner({ claudeBin: () => 'claude', claudeConfigDir: ccDir, daemonID: 'd-1', baseEnv: () => ({ PATH: '/usr/bin:/bin', DISABLE_AUTOUPDATER: '0' }) });
    const spec: RunSpec = { ...await piSpec(t, 1), candidate: { harness: 'claude', model: 'claude-opus-5-5', effort: 'low' }, workDir: '/workspace', prompt: 'p' };
    const { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: dialog, ...env } = (await r.command(spec, 'pftk_x')).env;
    assert.equal(dialog, '1', 'not in the recordings');
    const p = profile({ ...await r.command(spec, 'pftk_x'), env });
    assert.equal(p.argv.filter((a) => a === '--include-partial-messages').length, 1, mode.name);
    const argv = p.argv.filter((a) => a !== '--include-partial-messages');
    const matched = recs.filter((rec) => JSON.stringify(rec.argv) === JSON.stringify(argv) && JSON.stringify(rec.env) === JSON.stringify(p.env));
    assert.ok(matched.length > 0, `${mode.name}: no recorded system/init for argv ${JSON.stringify(argv)} env ${JSON.stringify(p.env)}`);
    for (const rec of matched) {
      assert.deepEqual(toolSurfaceDiff(rec.init.tools as string[], TaskClaudeTools), { missing: [], extra: [] }, rec.file);
      assert.deepEqual(contextFindings(rec.init), [], rec.file);
    }
  }
});

test('TestClaudeTaskRunsTheStepProfile', opts, async (t) => {
  await claudeHome(t);
  const ccDir = await tempDir(t);
  await writeFile(join(ccDir, 'settings.json'), '{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL-SENTINEL-438"}}', { mode: 0o600 });
  const r = runner({
    claudeBin: () => 'claude', claudeConfigDir: ccDir, daemonID: 'd-1',
    baseEnv: () => ({ PATH: '/usr/bin:/bin', DISABLE_AUTOUPDATER: '0', CLAUDE_CODE_MESSAGING_SOCKET: '/inherited.sock' }),
  });
  const spec: RunSpec = { ...await piSpec(t, 1), candidate: { harness: 'claude', model: 'claude-opus-5-5', effort: 'low' } };
  const cmd = await r.command(spec, 'pftk_x');
  const iso = claudeIsolationArgs();
  assert.deepEqual(cmd.args.slice(1, 1 + iso.length), iso, 'the isolation args right after -p');
  assert.equal(cmd.args[0], '-p');
  assert.ok(!cmd.args.includes('--bare'));
  assert.ok(containsSeq(cmd.args, ...claudeToolArgs(TaskClaudeTools)));
  const all = cmd.args.join(' ') + Object.entries(cmd.env).join(' ');
  assert.ok(!all.includes('tok-SENTINEL-SENTINEL-438') && !all.includes('/inherited.sock'));
  for (const [name, value] of Object.entries(claudeIsolationEnv())) assert.equal(cmd.env[name], value, name);
  assert.ok(!('CLAUDE_CONFIG_DIR' in cmd.env));
  const pi = await r.command(await piSpec(t, 1), 'pftk_x');
  assert.ok(!('CLAUDE_CODE_HARBOR_KITE' in pi.env), 'a pi task carries the claude isolation env');
  await writeFile(join(ccDir, 'settings.json'), '{not json');
  await assert.rejects(r.command(spec, 'pftk_x'), /settings\.json/);
});


test('the task agent environment carries PF_TASK_TOKEN and no station password or key; the token names the task', opts, async (t) => {
  const tokens = new TokenRegistry();
  const out = await tempDir(t);
  const pidFile = join(out, 'pid');
  const release = join(out, 'release');
  const station: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/home/station', LANG: 'C.UTF-8',
    POLYFORGE_CONFIG_DIR: '/state/config',
    PF_STATION_PASSWORD: 'fake-station-password-e8', PF_API_KEY: 'fake-aihub-e8', AIHUB_API_KEY: 'fake-aihub-e8',
    ANTHROPIC_API_KEY: 'fake-anthropic-e8', OPENAI_API_KEY: 'fake-openai-e8', CLAUDE_CODE_OAUTH_TOKEN: 'fake-claude-e8',
    GITHUB_TOKEN: 'fake-push-e8', LC_SMUGGLE: 'fake-push-e8',
  };
  const r = await fakePi(t, `cat >/dev/null
echo $$ > ${pidFile}
while [ ! -e ${release} ]; do sleep 0.05; done
echo '{"type":"message_update","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0}}'
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}'
`, { tokens, hub: 'cell-g6', daemonID: 'm-g6', socketPath: '/data/station.sock', baseEnv: () => station, envSecrets: () => ['fake-push-e8'],
    workspaceRoots: () => ['/workspace/osp-ws'] });
  const over = new AbortController();
  t.after(() => over.abort());
  const running = r.run(over.signal, await piSpec(t, 1000, { taskID: 'task_00000000000000e8', attempt: 2 }));
  let pid = 0;
  for (let i = 0; i < 200 && pid === 0; i++) {
    pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim()) || 0;
    if (pid === 0) await sleep(25);
  }
  assert.ok(pid > 0, 'the fake harness never started');
  const environ = (await procEnviron(pid)).filter((kv) => kv !== '');
  const names = environ.map((kv) => kv.slice(0, kv.indexOf('=')));
  assert.ok(!names.includes('PF_STATION_PASSWORD'), 'the station password reached the task agent');
  const secretValues = Object.entries(station).filter(([k]) => !['PATH', 'HOME', 'LANG', 'POLYFORGE_CONFIG_DIR'].includes(k)).map(([, v]) => v);
  for (const kv of environ) assert.ok(!secretValues.includes(kv.slice(kv.indexOf('=') + 1)), `a key reached the task agent as ${kv.slice(0, kv.indexOf('='))}`);
  for (const n of names) {
    const ok = n.startsWith('PF_') || n.startsWith('POLYFORGE_') ? isStepEnvPfName(n) : daemonEnvAllowed(n) || n === 'PI_CODING_AGENT_DIR' || n === 'NODE_COMPILE_CACHE';
    assert.ok(ok, `${n} reached the task agent`);
  }
  const tokenKV = environ.find((kv) => kv.startsWith('PF_TASK_TOKEN='));
  assert.ok(tokenKV, 'no PF_TASK_TOKEN');
  const claims = tokens.resolve('Bearer ' + tokenKV.slice('PF_TASK_TOKEN='.length));
  assert.deepEqual(claims, { cell: 'cell-g6', wi: '', step: 'task_00000000000000e8', round: 0, spawnN: 2, kind: 'task' });
  assert.ok(environ.includes('PF_TASK_ID=task_00000000000000e8') && environ.includes('PF_DAEMON_ID=m-g6') && environ.includes('PF_DAEMON_SOCKET=/data/station.sock'));
  assert.ok(environ.includes('POLYFORGE_CONFIG_DIR=/state/config'), 'no POLYFORGE_CONFIG_DIR');
  assert.ok(environ.includes('PF_STATION_WORKSPACES=["/workspace/osp-ws"]'), 'no PF_STATION_WORKSPACES');
  await writeFile(release, '');
  const { err } = await running;
  assert.equal(err, null);
  assert.equal(tokens.resolve('Bearer ' + tokenKV.slice('PF_TASK_TOKEN='.length)), null);
  assert.equal(tokens.size(), 0);
});

test('TestTaskAgentHasNoControllingTerminal (the station on a pty: `script` gives it one)', opts, async (t) => {
  const probe = join(repoRoot, 'packages/session/test/task/ctty-probe.ts');
  const home = await tempDir(t);
  const r = spawnSync('script', ['-qec', `${process.execPath} --conditions=source ${probe}`, '/dev/null'], {
    cwd: join(repoRoot, 'packages/session'), encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: home },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const m = /station=(\d+) agent=(\d+)/.exec(r.stdout);
  assert.ok(m, r.stdout);
  assert.notEqual(Number(m[1]), 0, 'precondition: the station runs on a terminal');
  assert.equal(Number(m[2]), 0, 'the task agent holds the station\'s controlling terminal');
});

test('a task refuses a harness whose facts deny task use before starting the process', opts, async (t) => {
  const marker = join(await tempDir(t), 'ran');
  const facts = {
    ...harnessFacts,
    pi: { ...harnessFacts.pi, uses: { ...harnessFacts.pi.uses, task: false } },
  };
  const r = await fakePi(t, `echo ran > '${marker}'\n`, { facts });
  const out = await r.run(never, await piSpec(t, 100));
  assert.match(out.err?.message ?? '', /does not support task/);
  assert.equal(existsSync(marker), false);
});

async function codexTask(t: TestContext, prompt: string, extra: Partial<RunSpec> = {}) {
  const dir = await tempDir(t, 'E8-codex-');
  const home = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const bin = join(dir, 'codex.mjs');
  await copyFile(new URL('../fixtures/codex-app-server.mjs', import.meta.url), bin);
  const facts = { ...harnessFacts, codex: { ...harnessFacts.codex, uses: { ...harnessFacts.codex.uses, task: true } } };
  const r = runner({ codexBin: () => bin, state: join(dir, 'state'), facts, classify: classifyExitFacts });
  const out = await r.run(never, { ...await piSpec(t, 100_000), candidate: parseCandidate('codex:gpt-6.1-sol:high'), prompt, ...extra });
  const received = (await readFile(`${bin}.jsonl`, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  return { ...out, bin, dir, received, call: (method: string) => received.find(line => line.method === method)?.params };
}

test('a Codex task runs one turn on the shared sign-in with its model and effort, keeps no record and reports what it wrote', opts, async (t) => {
  const contexts: (protocol.ContextUsage | null)[] = [];
  const { result, err, received, call, dir } = await codexTask(t, 'hello', { onContext: usage => contexts.push(usage) });
  assert.equal(err, null);
  assert.deepEqual(result, { report: 'heard hello', tokens: 210, tokenCapped: false });
  assert.deepEqual([received[0]!.argv, received[0]!.codexHome], [['app-server', '-c', 'cli_auth_credentials_store="file"'], join(dir, 'state', 'codex-step')]);
  assert.deepEqual([call('thread/start').model, call('thread/start').ephemeral, call('turn/start').effort], ['gpt-6.1-sol', true, 'high']);
  for (const method of ['thread/start', 'turn/start']) assert.equal(call(method).approvalsReviewer, 'user');
  const { as_of, ...context } = contexts.at(-1)!;
  assert.deepEqual(context, { model: 'gpt-6.1-sol', tokens: 310, window: 1000, percent: 31 });
  assert.ok(as_of);
});

test('a Codex task runs commands, and is refused file changes, MCP tools and whatever the host does not know', opts, async (t) => {
  const { result, err } = await codexTask(t, 'approvals');
  assert.equal(err, null);
  assert.equal(result.report, 'accept decline decline -32601');
});

test('a Codex task over its token cap is stopped in the middle of its turn', opts, async (t) => {
  const start = Date.now();
  const { result, err } = await codexTask(t, 'spend', { maxTokens: 400 });
  assert.equal(err, null);
  assert.deepEqual([result.tokenCapped, result.tokens], [true, 510]);
  assert.ok(Date.now() - start < 10_000);
});

test('a Codex task that is out of its allowance or refused its model fails with the reason Codex gave', opts, async (t) => {
  const limited = await codexTask(t, 'limited');
  assert.equal(limited.err?.message, `${limited.bin} failed: 429: You’ve hit your usage limit.`);
  assert.equal((limited.err as RunFailure).failureCause, 'rate_limited');
  const refused = await codexTask(t, 'hello', { candidate: parseCandidate('codex:missing') });
  assert.equal(refused.err?.message, `${refused.bin} failed: unknown model missing`);
  assert.equal((refused.err as RunFailure).failureCause, 'exit_model_class');
});
