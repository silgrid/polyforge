// The pi step spawner and the shared derivation (polyforge#286 dev.29 D1c, TS-SPLIT F22). Go:
// internal/polyforge/runtime/spawn_test.go, plus the spawn halves D1b left here (stepenv_test.go,
// w159_stepenv_container_engine_test.go) and spawn_equiv_test.go's journal / prompt failures. Go's scripted harness
// (TestHelperProcess re-invoking the test binary) is a node stand-in here; the frames are HX2's.
//
// Two Go cases change their assertion with the station's allow-list (D1b F8, A1 H3): an unlisted inherited
// variable (Go's PLAIN_VAR, an ANTHROPIC_* on a pi step, an inherited BASH_DEFAULT_TIMEOUT_MS) no longer reaches a
// pi step; they are pinned that way here, as a supervised dev.28 daemon already behaved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TokenRegistry } from '../../src/token/index.ts';
import type { ExitInfo } from '../../src/spawn/index.ts';
import {
  PiDispatchError, PiSpawner, StepAgentDirName, StepProc, defaultSpawner, messageCommandID, piIsolationFlags, startHarness,
  stepAgentDir, stepAgentSessionsDir, locateLiveTranscript,
} from '../../src/runtime/spawn/index.ts';
import type { Config } from '../../src/runtime/state/index.ts';
import { stepTMPLink, type StepEnv } from '../../src/runtime/proc/index.ts';
import {
  alive, cleanup, mkdirp, nodeStandIn, procEnviron, setEnv, standIn, tempDir, tokenOpts, until, waitFile, waitGone,
} from './helpers.ts';

const T = { timeout: 30_000 };

function pi(cfg: Config, opts = tokenOpts()): PiSpawner {
  return new PiSpawner(cfg, opts);
}

test('TestSpawnIsolationFlags: transport, isolation flags, no --no-extensions, cwd = capsule', T, async () => {
  const cmd = await pi({ piBin: '/nonexistent-pi' }).buildCmd({ workItemID: 'wi_iso', capsuleDir: '/caps', sessionHandle: 'ab12cd34', spawnN: 7 }, 'pfst_x');
  assert.equal(cmd.bin, '/nonexistent-pi');
  const joined = cmd.args.join(' ');
  for (const want of ['--mode rpc', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve']) {
    assert.ok(joined.includes(want), `argv must contain ${want}: ${joined}`);
  }
  assert.ok(!joined.includes('--no-extensions'), 'argv must NOT contain --no-extensions');
  assert.equal(cmd.cwd, '/caps');
  assert.deepEqual(cmd.args.slice(0, 6), ['--mode', 'rpc', ...piIsolationFlags]);
});

test('TestSpawnStepAgentDirectoryEnv: the dedicated agent dir and its session store, never the operator dir', T, async (t) => {
  const data = await tempDir(t);
  const operator = await tempDir(t);
  const cfg: Config = { piBin: '/nonexistent-pi', dataDir: data, harnessRoot: data, operatorAgentDir: operator };
  const cmd = await pi(cfg).buildCmd({ workItemID: 'wi_dir', capsuleDir: '/caps', spawnN: 1 }, 'pfst_x');
  assert.equal(cmd.env.PI_CODING_AGENT_DIR, stepAgentDir(cfg));
  assert.ok(cmd.env.PI_CODING_AGENT_SESSION_DIR!.startsWith(stepAgentSessionsDir(cfg) + '/'));
  assert.notEqual(cmd.env.PI_CODING_AGENT_DIR, operator);
  assert.ok(!cmd.args.join(' ').includes('--no-extensions'));
  // a harness-root override moves the session store with the root
  const cmd2 = await pi({ piBin: '/nonexistent-pi', dataDir: data, harnessRoot: '/elsewhere' }).buildCmd({ capsuleDir: '/caps' }, 'pfst_x');
  assert.ok(cmd2.env.PI_CODING_AGENT_SESSION_DIR!.startsWith('/elsewhere/step-agent-sessions/'), cmd2.env.PI_CODING_AGENT_SESSION_DIR);
});

test('TestSpawnPiSessionDirIsWhereTheLocatorLooks (spawn half): the env value is the dir the locator scans', T, async (t) => {
  const data = await tempDir(t);
  const cfg: Config = { piBin: '/nonexistent-pi', dataDir: data, harnessRoot: data, operatorAgentDir: await tempDir(t) };
  const capsuleDir = await mkdirp(join(await tempDir(t), 'capsules', 'polyforge-211'));
  const cmd = await pi(cfg).buildCmd({ workItemID: 'wi_loc', capsuleDir, spawnN: 1 }, 'pfst_x');
  const sessionDir = cmd.env.PI_CODING_AGENT_SESSION_DIR!;
  const spawnAt = new Date();
  await mkdirp(sessionDir);
  const live = join(sessionDir, '2026-10-18T12-33-17-007Z_01a14f00-86ce-75c6-872f-5c6fe65c675d.jsonl');
  await writeFile(live, '{"type":"session"}\n');
  assert.equal(await locateLiveTranscript(stepAgentSessionsDir(cfg), capsuleDir, spawnAt), live);
  const other = await pi(cfg).buildCmd({ capsuleDir: join(await tempDir(t), 'polyforge-212') }, 'pfst_x');
  assert.notEqual(other.env.PI_CODING_AGENT_SESSION_DIR, sessionDir, 'two capsules must not share one pi session dir');
});

test('TestSpawnResumeAddsSessionArg: --session on a resume only', T, async () => {
  const sp = pi({});
  const cmd = await sp.buildCmd({ transcriptPath: '/caps/session/t.jsonl', resume: true, capsuleDir: '/caps' }, 'pfst_x');
  assert.ok(cmd.args.join(' ').includes('--session /caps/session/t.jsonl'));
  const fresh = await sp.buildCmd({ capsuleDir: '/caps' }, 'pfst_x');
  assert.ok(!fresh.args.includes('--session'));
  assert.equal(cmd.bin, 'pi');
});

test('model pin and effort ride argv (--model, --thinking)', T, async () => {
  const cmd = await pi({}).buildCmd({ capsuleDir: '/caps', model: 'gw/m-1' }, 'pfst_x');
  assert.deepEqual(cmd.args.slice(-2), ['--model', 'gw/m-1']);
  assert.ok(!cmd.args.includes('--thinking'));
});

test('TestSpawnEnvSanitized: PF_*/POLYFORGE_*, renamed secrets and unlisted names stripped; the markers set', T, async (t) => {
  setEnv(t, {
    POLYFORGE_API_KEY: 'machine-key', PF_LEAK: 'leak', PF_AGENT_ROLE: 'spoofed-role', PF_CHAT_ID: 'chat_leak',
    PF_DAEMON_SOCKET: '/spoofed.sock', SOME_OTHER_NAME: 'machine-key', LANG: 'machine-key', LC_ALL: 'keep-me',
    PLAIN_VAR: 'keep-me', PF_STATION_PASSWORD: 'station-pw',
  });
  const cmd = await pi({ machineID: 'm-env', daemonSocket: '/d/daemon.sock', envSecrets: ['machine-key'] })
    .buildCmd({ workItemID: 'wi_env', capsuleDir: '/caps', sessionHandle: 'ab12cd34', spawnN: 2 }, 'pfst_x');
  const env = cmd.env;
  for (const gone of ['POLYFORGE_API_KEY', 'PF_LEAK', 'PF_AGENT_ROLE', 'PF_CHAT_ID', 'SOME_OTHER_NAME', 'PF_STATION_PASSWORD',
    'PF_SESSION_HANDLE', 'PF_SPAWN_N']) {
    assert.equal(gone in env, false, `${gone} must not reach the step`);
  }
  assert.equal(env.LANG, undefined, 'an allow-listed name carrying the secret value is stripped (renamed secret)');
  assert.equal(env.LC_ALL, 'keep-me', 'an allow-listed name passes');
  assert.equal(env.PLAIN_VAR, undefined, 'allow-list: an unlisted name no longer passes (Go kept PLAIN_VAR)');
  assert.equal(env.PF_WI_ID, 'wi_env');
  assert.equal(env.PF_DAEMON_ID, 'm-env');
  assert.equal(env.PF_DAEMON_SOCKET, '/d/daemon.sock');
  assert.ok(!Object.values(env).includes('machine-key'));
});

test('设置 › Harness › 环境变量: a pi step carries the owner\'s Pi variables under every name polyforge sets (polyforge#326)', T, async (t) => {
  const data = await tempDir(t);
  const owner = { OWN_FLAG: 'on', HTTPS_PROXY: 'http://owner-proxy.example.test:3128', PI_CODING_AGENT_DIR: '/spoofed-agent',
    PF_WI_ID: 'spoofed', POLYFORGE_X: 'x', 'BAD-NAME': 'x', '': 'x' };
  const cmd = await pi({ dataDir: data, harnessRoot: data, piEnv: () => owner }).buildCmd({ workItemID: 'wi_own', capsuleDir: '/caps' }, 'pfst_x');
  assert.equal(cmd.env.OWN_FLAG, 'on');
  assert.equal(cmd.env.HTTPS_PROXY, 'http://owner-proxy.example.test:3128');
  assert.equal(cmd.env.PI_CODING_AGENT_DIR, stepAgentDir({ harnessRoot: data }));
  assert.equal(cmd.env.PF_WI_ID, 'wi_own');
  assert.equal(cmd.env.PF_STEP_TOKEN, 'pfst_x');
  for (const gone of ['POLYFORGE_X', 'BAD-NAME', '']) assert.equal(gone in cmd.env, false, gone);
  // Without a source, none.
  assert.equal('OWN_FLAG' in (await pi({}).buildCmd({ capsuleDir: '/caps' }, 'pfst_x')).env, false);
});

test('TestSpawnEnvRetiredVarsNeverInjected: no deleted identity/role vars; no socket without one configured', T, async () => {
  const cmd = await pi({}).buildCmd({ workItemID: 'wi_env', capsuleDir: '/caps' }, 'pfst_x');
  for (const gone of ['PF_INSTANCE_ID', 'PF_SESSION_ID', 'PF_GENERATION', 'PF_DAEMON_SOCKET', 'PF_AGENT_ROLE']) {
    assert.equal(gone in cmd.env, false, gone);
  }
});

test('the dispatch token rides PF_STEP_TOKEN only; NODE_COMPILE_CACHE under the data dir (G7 a)', T, async (t) => {
  const data = await tempDir(t);
  const cmd = await pi({ dataDir: data, harnessRoot: data }).buildCmd({ capsuleDir: '/caps' }, 'pfst_secret');
  assert.equal(cmd.env.PF_STEP_TOKEN, 'pfst_secret');
  assert.ok(!cmd.args.join(' ').includes('pfst_secret'));
  assert.equal(cmd.env.NODE_COMPILE_CACHE, join(data, 'node-compile-cache'));
  const bare = await pi({}).buildCmd({ capsuleDir: '/caps' }, 'pfst_secret');
  assert.equal('NODE_COMPILE_CACHE' in bare.env, false, 'a bare Config owns no data dir');
});

test('TestPiStepEnvKeepsInheritedAnthropic (allow-list): an inherited ANTHROPIC_* never reaches a pi step', T, async (t) => {
  setEnv(t, { ANTHROPIC_BASE_URL: 'junk', ANTHROPIC_AUTH_TOKEN: 'junk' });
  const cmd = await pi({}).buildCmd({ capsuleDir: '/c', spawnN: 1 }, 'pfst_x');
  assert.equal('ANTHROPIC_BASE_URL' in cmd.env, false);
  assert.equal('ANTHROPIC_AUTH_TOKEN' in cmd.env, false);
});

test('TestPiStepEnvGetsNoBashTimeouts: pi gets no Bash timeout, inherited or added', T, async (t) => {
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: '123', BASH_MAX_TIMEOUT_MS: undefined });
  const cmd = await pi({ toolWindowMs: 20 * 60_000 }).buildCmd({ capsuleDir: '/c', spawnN: 1 }, 'pfst_x');
  assert.equal('BASH_DEFAULT_TIMEOUT_MS' in cmd.env, false);
  assert.equal('BASH_MAX_TIMEOUT_MS' in cmd.env, false);
});

const bareStepEnv: StepEnv = {
  commandPath: '', pfDir: '', python: '/usr/bin/python3', cell: 'default', cellServer: 'https://hub', deployEnv: '/c/deploy.env',
  cellTargets: [{ profile: 'default', server: 'https://hub', deployEnv: '/c/deploy.env' }], containerEngine: 'podman',
};

test('TestStepEnvInjectedOnBothHarnesses / TestContainerEngineIsInjectedOnBothHarnesses (pi half)', T, async () => {
  const cmd = await pi({ stepEnv: () => bareStepEnv }).buildCmd({ capsuleDir: '/caps', laneDir: '/caps/workflows/develop', round: 2, stepID: 'build', spawnN: 3, params: new Map([['pi_subagents', 'off'], ['depth', '2']]) }, 'pfst_x');
  assert.equal(cmd.env.PF_PYTHON, '/usr/bin/python3');
  assert.equal(cmd.env.PF_CELL, 'default');
  assert.equal(cmd.env.PF_CONTAINER_ENGINE, 'podman');
  assert.equal(cmd.env.PF_LANE_DIR, '/caps/workflows/develop');
  assert.equal(cmd.env.PF_ROUND, '2');
  assert.equal(cmd.env.PF_STEP, 'build');
  assert.equal(cmd.env.PF_SPAWN, '3');
  assert.equal(cmd.env.PF_PARAM_DEPTH, '2', 'a param reaches the step (Map → record)');
  assert.equal(cmd.env.PF_PARAM_PI_SUBAGENTS, 'off');
  assert.equal(cmd.env.TMPDIR, stepTMPLink('/caps'));
});

test('TestStepEnvAbsentWithoutSource (pi half): no step env source, no cell facts', T, async () => {
  const cmd = await pi({}).buildCmd({ capsuleDir: '/caps' }, 'pfst_x');
  for (const name of ['PF_PYTHON', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_CELL_TARGETS', 'PF_CONTAINER_ENGINE']) {
    assert.equal(name in cmd.env, false, name);
  }
});

test('TestToolWindowEnvFollowsDeclaredWindow (pi half): the declared window, else the global, else 30m', T, async () => {
  assert.equal((await pi({}).buildCmd({ capsuleDir: '/c' }, 'x')).env.PF_TOOL_WINDOW_MS, '1800000');
  assert.equal((await pi({ toolWindowMs: 20 * 60_000 }).buildCmd({ capsuleDir: '/c' }, 'x')).env.PF_TOOL_WINDOW_MS, '1200000');
  assert.equal((await pi({ toolWindowMs: 20 * 60_000 }).buildCmd({ capsuleDir: '/c', toolWindowMs: 120 * 60_000 }, 'x')).env.PF_TOOL_WINDOW_MS, '7200000');
});

test('messageCommandID is spawn-scoped: pf-msg-<spawnN>-<n>', T, () => {
  assert.equal(messageCommandID(3, 1), 'pf-msg-3-1');
  assert.equal(messageCommandID(2, 14), 'pf-msg-2-14');
});

test('the pi_subagents gate: an invalid value and an on without a data dir refuse with their class', T, async () => {
  const sp = pi({ piBin: '/nonexistent-pi' });
  const ac = new AbortController();
  await assert.rejects(sp.spawn(ac.signal, { initialPrompt: 'p', params: new Map([['pi_subagents', 'maybe']]) }), (err: unknown) =>
    err instanceof PiDispatchError && err.kind === 'pi_subagents_invalid' && err.message.startsWith('pi compatibility rejected [pi_subagents_invalid]: pi_subagents "maybe" is invalid'));
  await assert.rejects(sp.spawn(ac.signal, { initialPrompt: 'p', params: new Map([['pi_subagents', 'on']]) }), (err: unknown) =>
    err instanceof PiDispatchError && err.kind === 'pi_resources' &&
    err.message === 'pi compatibility rejected [pi_resources]: embedded resource validation failed: the daemon owns no step agent directory (no data dir) (stage=resources)');
});

test('spawn without an initial prompt is refused before anything starts; no token outlives it', T, async () => {
  const opts = tokenOpts();
  await assert.rejects(pi({ piBin: '/nonexistent-pi' }, opts).spawn(new AbortController().signal, {}), /runtime: spawn without an initial prompt/);
  assert.equal(opts.tokens.size(), 0);
});

test('TestDefaultSpawnerFillsTheHarnessRoot: the factory fills the Config it is handed', T, async (t) => {
  const data = await tempDir(t);
  const cfg: Config = { piBin: '/nonexistent-pi', dataDir: data, operatorAgentDir: await tempDir(t) };
  const hs = defaultSpawner(cfg, tokenOpts());
  assert.equal(stepAgentDir(cfg), join(data, StepAgentDirName));
  const cmd = await hs.pi.buildCmd({ workItemID: 'wi_fill', capsuleDir: '/caps', spawnN: 1 }, 'pfst_x');
  assert.equal(cmd.env.PI_CODING_AGENT_DIR, join(data, StepAgentDirName));
});

test('TestHarnessSpawnerRefusesUnknownHarness', T, async () => {
  await assert.rejects(defaultSpawner({}, tokenOpts()).spawn(new AbortController().signal, { harness: 'codex', initialPrompt: 'x' }),
    /runtime: unknown step harness "codex"/);
});

// ---------------------------------------------------------------------------
// The real derivation against a node stand-in (Go: TestHelperProcess).

/** Go's scripted harness: one fixture record at birth, every stdin line captured, pi 1.4.0's prompt answers. */
const scripted = String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const env = process.env;
if (env.PF_CAPSULE) writeFileSync(env.PF_CAPSULE + '/child-env.json', JSON.stringify(env));
const out = (rec) => process.stdout.write(JSON.stringify(rec) + '\n');
process.stdout.write('{"type":"agent_start"}\n');
const die = process.argv.includes('--model') && process.argv[process.argv.indexOf('--model') + 1] === 'die';
if (die) {
  out({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'model example-gateway/nope not found' }] });
  process.stderr.write('fatal: model example-gateway/nope not found\n');
  process.exit(7);
}
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (env.PF_CAPSULE) appendFileSync(env.PF_CAPSULE + '/stdin-capture.jsonl', line + '\n');
  let cmd; try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === 'prompt') out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
});
rl.on('close', () => process.exit(0));
`;

async function scriptedHarness(t: import('node:test').TestContext): Promise<{ capDir: string; cfg: Config; opts: { tokens: TokenRegistry; cell: string } }> {
  const capDir = await tempDir(t);
  await mkdirp(join(capDir, 'session'));
  const bin = await nodeStandIn(await tempDir(t), scripted, 'fake-pi');
  return { capDir, cfg: { piBin: bin, machineID: 'm-1' }, opts: tokenOpts() };
}

test('TestPiRPCInitialPrompt: the prompt is a `pf-init` prompt command on stdin', T, async (t) => {
  const { capDir, cfg, opts } = await scriptedHarness(t);
  const h = await pi(cfg, opts).spawn(new AbortController().signal, {
    workItemID: 'wi_rpc', capsuleDir: capDir, sessionHandle: 'ab12cd34', spawnN: 1, initialPrompt: 'begin the work item',
    journal: async () => {},
  });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));
  const line = (await waitFile(join(capDir, 'stdin-capture.jsonl'))).trim();
  const cmd = JSON.parse(line) as { id: string; type: string; message: string };
  assert.deepEqual({ id: cmd.id, type: cmd.type, message: cmd.message }, { id: 'pf-init', type: 'prompt', message: 'begin the work item' });
});

test('TestSpawnSessionIdentityEnvReachesChild: markers, the socket and the token reach the child; no secret', T, async (t) => {
  const { capDir, cfg, opts } = await scriptedHarness(t);
  cfg.daemonSocket = join(capDir, 'elsewhere', 'daemon.sock');
  setEnv(t, { PF_STATION_PASSWORD: 'station-pw-sentinel' });
  const h = await pi(cfg, opts).spawn(new AbortController().signal, {
    workItemID: 'wi_inst', capsuleDir: capDir, sessionHandle: 'fp-public', spawnN: 2, stepID: 'build', round: 1,
    initialPrompt: 'begin', journal: async () => {},
  });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));
  const env = JSON.parse(await waitFile(join(capDir, 'child-env.json'))) as Record<string, string>;
  assert.equal(env.PF_WI_ID, 'wi_inst');
  assert.equal(env.PF_DAEMON_ID, 'm-1');
  assert.equal(env.PF_DAEMON_SOCKET, cfg.daemonSocket);
  for (const gone of ['PF_SESSION_HANDLE', 'PF_SPAWN_N', 'PF_AGENT_ROLE', 'PF_STATION_PASSWORD']) assert.equal(gone in env, false, gone);
  assert.ok(!JSON.stringify(env).includes('fp-public'), 'the public fingerprint is journal-only');
  // the token: present, live, and it names this dispatch
  assert.match(env.PF_STEP_TOKEN!, /^pfst_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(opts.tokens.resolve('Bearer ' + env.PF_STEP_TOKEN), { cell: 'default', wi: 'wi_inst', step: 'build', round: 1, spawnN: 2, kind: 'step' });
  // /proc agrees with what the child saw
  const proc = await procEnviron(h.pid());
  assert.equal(proc.PF_STEP_TOKEN, env.PF_STEP_TOKEN);
});

test('TestSpawnOnRecordFeedsEveryStdoutRecord: the startup record reaches onRecord verbatim', T, async (t) => {
  const { capDir, cfg, opts } = await scriptedHarness(t);
  const seen: string[] = [];
  const h = await pi(cfg, opts).spawn(new AbortController().signal, {
    workItemID: 'wi_tap', capsuleDir: capDir, sessionHandle: 'ab12cd34', spawnN: 1, initialPrompt: 'begin',
    journal: async () => {}, onRecord: (line) => void seen.push(line),
  });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));
  await until('onRecord saw the startup record', () => seen.length >= 1);
  assert.ok(seen[0]!.includes('"type":"agent_start"'), seen[0]);
});

test('TestSpawnExitInfoCarriesCodeStderrAndTailRecords: onExit after every record, code and stderr tail; token revoked', T, async (t) => {
  const { capDir, cfg, opts } = await scriptedHarness(t);
  const order: string[] = [];
  let info: ExitInfo | null = null;
  const h = await pi(cfg, opts).spawn(new AbortController().signal, {
    workItemID: 'wi_exit', capsuleDir: capDir, sessionHandle: 'ab12cd34', spawnN: 1, initialPrompt: 'begin', model: 'die',
    journal: async () => {}, onRecord: () => void order.push('record'), onExit: (e) => { order.push('exit'); info = e; },
  }).catch((err: unknown) => err as Error);
  // the stand-in may die before the prompt lands: either the spawn answered and the process then exited, or the
  // injection failed and the error carries the stderr — both are Go's outcomes for a harness dead at startup
  if (!(h instanceof StepProc)) {
    assert.match((h as Error).message, /initial prompt injection failed \(process torn down\).*harness stderr: fatal: model example-gateway\/nope not found/s);
  } else {
    await until('the dying harness reported done', () => h.done());
    assert.ok(order.length >= 3 && order.at(-1) === 'exit', String(order));
    assert.equal(info!.code, 7);
    assert.ok(info!.stderrTail.includes('model example-gateway/nope not found'));
    assert.equal(h.exitInfo().code, 7);
    assert.equal(h.alive(), false);
  }
  await until('the dispatch token was revoked with the process', () => opts.tokens.size() === 0);
});

test('spawn_equiv TestSpawnJournalFailureTearsDown (pi): the journal failure kills the fresh process, token revoked', T, async (t) => {
  const dir = await tempDir(t);
  const ready = join(dir, 'ready');
  const bin = await standIn(dir, `: > '${ready}'\ncat >/dev/null\n`);
  const opts = tokenOpts();
  let pid = 0;
  await assert.rejects(pi({ piBin: bin }, opts).spawn(new AbortController().signal, {
    capsuleDir: dir, initialPrompt: 'p',
    journal: async (p) => {
      pid = p;
      await until('the stand-in is up', async () => (await readFile(ready).catch(() => null)) !== null, 5_000);
      throw new Error('journal down');
    },
  }), /runtime: spawn journal failed \(process torn down\): journal down/);
  assert.ok(pid > 0);
  await waitGone(pid);
  assert.equal(opts.tokens.size(), 0);
});

test('spawn_equiv TestSpawnPromptFailureCarriesStderr (pi): a harness dead at startup; the error carries its stderr', T, async (t) => {
  const dir = await tempDir(t);
  const bin = await standIn(dir, 'exec 0<&-\necho stand-in-died-at-startup >&2\nexit 3\n');
  let pid = 0;
  await assert.rejects(pi({ piBin: bin }).spawn(new AbortController().signal, {
    capsuleDir: dir, initialPrompt: 'x'.repeat(1 << 20), journal: async (p) => { pid = p; },
  }), /initial prompt injection failed \(process torn down\).*harness stderr: stand-in-died-at-startup/s);
  await waitGone(pid);
});

test('spawn_equiv TestStepTMPDIRProductionSpawn (pi half): TMPDIR is the capsule own, created before the birth, by its short link', T, async (t) => {
  const capsule = await tempDir(t);
  setEnv(t, { TMPDIR: join(await tempDir(t), 'inherited') });
  cleanup(t, () => rm(stepTMPLink(capsule), { force: true }));
  const report = join(capsule, 'tmp-report');
  const bin = await standIn(capsule, `printf '%s|%s|%s|%s\\n' "$TMPDIR" "$(cd "$TMPDIR" && pwd -P)" "$(test -d "$TMPDIR" && echo true || echo false)" "$(test -w "$TMPDIR" && echo true || echo false)" > '${report}'\ncat >/dev/null\n`);
  const h = await pi({ piBin: bin }).spawn(new AbortController().signal, { workItemID: 'wi-tmp', capsuleDir: capsule, initialPrompt: 'p' });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));
  assert.equal(await waitFile(report), `${stepTMPLink(capsule)}|${await realpath(join(capsule, 'artifacts', 'downloads', 'tmp'))}|true|true\n`);
});

test('command_path unset: a step starts from the environment the station hands the runtime — mise\'s shims and directories, not the process\'s own', T, async (t) => {
  const capsule = await tempDir(t);
  const shims = await mkdirp(join(await tempDir(t), 'mise', 'shims'));
  const data = join(shims, '..');
  // a shim is mise itself: without its directories it has no version to run
  await standIn(shims, 'test -n "$MISE_DATA_DIR" || { echo "mise ERROR No version is set for shim: go" >&2; exit 1; }\necho "go version go1.26.11-fake"\n', 'go');
  setEnv(t, { MISE_DATA_DIR: undefined });
  const baseEnv = { ...process.env, PATH: `${shims}:${process.env.PATH ?? ''}`, MISE_DATA_DIR: data, MISE_CONFIG_DIR: join(data, 'config') };
  const report = join(capsule, 'go-report');
  const bin = await standIn(capsule, `printf '%s|%s|%s\\n' "$(command -v go)" "$(go version 2>&1)" "$MISE_CONFIG_DIR" > '${report}'\ncat >/dev/null\n`);
  const h = await pi({ piBin: bin, stepEnv: () => bareStepEnv, baseEnv: () => baseEnv })
    .spawn(new AbortController().signal, { workItemID: 'wi-mise', capsuleDir: capsule, initialPrompt: 'p' });
  cleanup(t, () => h.terminate(3_000).catch(() => {}));
  assert.equal(await waitFile(report), `${join(shims, 'go')}|go version go1.26.11-fake|${join(data, 'config')}\n`);
});

test('startHarness: a missing binary rejects as a start failure (no process, no token)', T, async (t) => {
  const opts = tokenOpts();
  const dir = await tempDir(t);
  await assert.rejects(pi({ piBin: join(dir, 'no-such-pi') }, opts).spawn(new AbortController().signal, { capsuleDir: dir, initialPrompt: 'p' }),
    /runtime: harness start failed: spawn .*no-such-pi ENOENT/);
  assert.equal(opts.tokens.size(), 0);
});

test('startHarness: setsid — the child leads its own session and group; journal gets (pid, kernel birth) first', T, async (t) => {
  const dir = await tempDir(t);
  const bin = await standIn(dir, 'sleep 300 &\nexec cat >/dev/null\n');
  let journaled: [number, string] | null = null;
  const stub = (child: import('node:child_process').ChildProcess) => {
    const exited = new Promise<ExitInfo>((resolve) => child.once('exit', (code) => resolve({ code: code ?? -1, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false })));
    let done = false;
    void exited.then(() => { done = true; });
    child.stdout!.resume();
    child.stderr!.resume();
    return {
      pid: () => child.pid ?? 0,
      writeLine: async () => {},
      closeInput: () => void child.stdin!.end(),
      inputClosed: () => child.stdin!.writableEnded,
      exited,
      done: () => done,
      exitInfo: () => ({ code: -1, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false }),
    };
  };
  const d = await startHarness({ bin, args: [], cwd: dir, env: { PATH: process.env.PATH ?? '' } }, {
    capsuleDir: dir, journal: async (pid, startedAt) => { journaled = [pid, startedAt]; },
  }, stub);
  cleanup(t, () => d.terminate(3_000).catch(() => {}));
  assert.deepEqual(journaled, [d.pid, d.startedAt]);
  const stat = await readFile(`/proc/${d.pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  assert.equal(Number(f[2]), d.pid, 'pgrp = pid (group leader)');
  assert.equal(Number(f[3]), d.pid, 'session = pid (setsid)');
  assert.equal(Number(f[4]), 0, 'no controlling terminal');
  // the group (leader + its background sleep) dies with terminate
  await until('the background member is up', async () => (await readFile(`/proc/${d.pid}/task/${d.pid}/children`, 'utf8').catch(() => '')).trim() !== '', 5_000);
  const member = Number((await readFile(`/proc/${d.pid}/task/${d.pid}/children`, 'utf8')).trim().split(' ')[0]);
  await d.terminate(5_000);
  await waitGone(d.pid);
  await waitGone(member);
  assert.equal(await alive(member), false);
});
