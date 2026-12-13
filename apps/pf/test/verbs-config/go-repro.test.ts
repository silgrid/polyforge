import { workCalls } from '../../src/shared/work.ts';
// go-repro.test.ts — the Go tests of the config verbs that drive functions rather than recorded pf runs,
// ported by name (polyforge#286 dev.29 C4; B2 handoff §6: config_cas 11, verbs_config 9, verbs_cell 5 → op
// level). The goldens of the others replay in golden.test.ts. Not ported, with why:
//   TestCheckExpectationAcceptsUnchangedSnapshot, TestCheckExpectationWorkspaceKeyDiff,
//   TestWireNullFileSHA256DrivesAbsentAndStale — --expect-state (TS-SPLIT §9.1 K-3);
//   TestCellCleanupRefusesDefaultAndBadArgs — `pf cell`'s one CLI action is the read-only `list` (O1/O-a;
//   #286 release: the migration scripts read it, below) and cleanup is not one of the four ops.
// TestCellRefusedInStepAndTaskMode is ported over `pf cell list` (the lifecycle actions have no CLI).
// The --expect-state wire-null cases are kept as their --expect-hash absent equivalents (the same creation
// and refusal paths).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeLockDir, asPfError } from '@polyforge/kernel';
import {
  defaultBarLoadThreshold, defaultMaxConcurrentBars, defaultMaxConcurrentJobs, loadFileConfig,
} from '../../../../packages/settings/src/index.ts';
import type { AihubClient } from '@polyforge/hub';
import { hubAdd, hubList, hubRemove, hubRotateKey, checkFileExpectation, expectsAbsent, parseConfigWriteArgs } from '../../src/verbs/config/index.ts';
import { udsTransport } from '../../src/transport/index.ts';
import type { OpContext } from '../../src/kernel/op.ts';
import { fakeStation, hermeticEnv, json, runPf, tempDir, wfFixture, type Seen } from './helpers.ts';

const hashOf = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const T = { timeout: 30_000 };

// ---------------------------------------------------------------------------
// config_cas_test.go

test('TestCheckFileExpectationRefusesStaleHashWithDiff', T, () => {
  const raw = 'server = "http://127.0.0.1:1"\napi_key = "OLD"\n\n[daemon]\nmax_concurrent_jobs = 6\n';
  let err: unknown;
  try {
    checkFileExpectation({ hash: 'a'.repeat(64), hashSet: true }, raw, true);
  } catch (e) {
    err = e;
  }
  const ae = asPfError(err);
  assert.equal(ae?.code, 'CORE-409', `stale hash must be a CORE-409 refusal, got ${String(err)}`);
  assert.ok(ae.detail.includes('max_concurrent_jobs') && ae.detail.includes('6'), ae.detail);
  assert.ok(!ae.extra!.text.includes('OLD'), `api_key values must never appear in the diff: ${ae.extra!.text}`);
});

test('TestCheckFileExpectationAcceptsMatchingHashAndAbsent', T, () => {
  const raw = 'server = "x"\n';
  checkFileExpectation({ hash: hashOf(raw), hashSet: true }, raw, true);
  checkFileExpectation({ hash: 'absent', hashSet: true }, '', false);
  assert.throws(() => checkFileExpectation({ hash: 'absent', hashSet: true }, raw, true), /CORE-409/);
});

test('TestParseConfigWriteArgsKeepsNegativeValuePositional', T, () => {
  const r = parseConfigWriteArgs(['stall_window', '-1m', '--expect-hash', 'abc', '--workspace', '/ws']);
  assert.deepEqual(r.pos, ['stall_window', '-1m']);
  assert.deepEqual(r.exp, { hash: 'abc', hashSet: true });
  assert.equal(r.workspace, '/ws');
  assert.equal(r.cwd, '');
});

test('TestExpectsAbsent (the --expect-hash half; the wire-null half is K-3)', T, () => {
  assert.equal(expectsAbsent({ hash: 'absent', hashSet: true }), true);
  assert.equal(expectsAbsent({ hash: 'a'.repeat(64), hashSet: true }), false);
  assert.equal(expectsAbsent({ hash: '', hashSet: false }), false);
  assert.throws(() => parseConfigWriteArgs(['claude_bin', '--expect-state', '{"file_sha256":null}']), /unknown option "--expect-state"/);
});

/** Go's w22WorkspaceCtx: a cli.toml mapping a workspace (alpha, beta), a station naming the lanes' dir. */
async function w22(): Promise<{ env: Record<string, string>; ws: string; cfg: string }> {
  const f = await wfFixture('');
  return { env: f.env, ws: f.ws, cfg: f.cfgPath };
}

test('TestWorkspaceCreateUnderWireNullExpectation (as --expect-hash absent)', T, async () => {
  const { env, ws, cfg } = await w22();
  const r = await runPf(['--config', cfg, 'config', 'set', 'steps.alpha.grill.models', 'pi:zeta', '--workspace', ws, '--expect-hash', 'absent'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(readFileSync(join(ws, '.polyforge.yaml'), 'utf8').includes('models'));
  assert.equal(existsSync(join(ws, '.polyforge.wlock')), false);
});

test('TestWorkspaceWireNullExpectationRefusesExisting (as --expect-hash absent)', T, async () => {
  const { env, ws, cfg } = await w22();
  const orig = 'steps:\n  alpha:\n    grill: { models: ["pi:zeta"] }\n';
  writeFileSync(join(ws, '.polyforge.yaml'), orig, { mode: 0o644 });
  const r = await runPf(['--json', '--config', cfg, 'config', 'set', 'steps.alpha.grill.models', 'pi:other', '--workspace', ws, '--expect-hash', 'absent'], env);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stderr).code, 'CORE-409');
  assert.equal(readFileSync(join(ws, '.polyforge.yaml'), 'utf8'), orig);
});

test('TestWorkspaceUnsetOnAbsentYamlWritesNothing', T, async () => {
  for (const extra of [[], ['--expect-hash', 'absent']]) {
    const { env, ws, cfg } = await w22();
    const r = await runPf(['--config', cfg, 'config', 'unset', 'steps.alpha.grill.models', '--workspace', ws, ...extra], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(existsSync(join(ws, '.polyforge.yaml')), false);
  }
  // with no expectation, a set on an absent yaml is the CORE-409 creation refusal
  const { env, ws, cfg } = await w22();
  const r = await runPf(['--config', cfg, 'config', 'set', 'steps.alpha.grill.models', 'pi:zeta', '--workspace', ws], env);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'pf: CORE-409: the workspace yaml is absent; creating it needs --expect-hash absent\n');
});

// ---------------------------------------------------------------------------
// verbs_config_test.go (the goldens of the steps.* tests replay in golden.test.ts)

test('TestConfigSetNotifiesDaemonAfterReleasingTheWriterFlock (the F16 lock dir is gone at notify time)', T, async () => {
  const dir = tempDir('c4-notify-');
  const cfg = join(dir, 'cli.toml');
  writeFileSync(cfg, 'server = "http://127.0.0.1:1"\n', { mode: 0o600 });
  let state = 'no-reload';
  const st = await fakeStation((req, res) => {
    if (req.path === '/config/reload') {
      state = existsSync(writeLockDir(cfg)) ? 'held' : 'free';
      return json(res, 200, '{"outcomes":[{"key":"claude_bin","class":"live","status":"applied"}]}');
    }
    json(res, 404, '{"code":"DAEMON-404","detail":"no route"}');
  });
  const r = await runPf(['--config', cfg, '--socket', st.sock, 'config', 'set', 'claude_bin', '/opt/claude-b'], hermeticEnv());
  assert.equal(r.code, 0, r.stderr);
  assert.equal(state, 'free', 'the writer lock was still held while the CLI waited on POST /config/reload');
  assert.ok(readFileSync(cfg, 'utf8').includes('claude_bin = "/opt/claude-b"'));
  assert.equal(r.stdout, 'claude_bin: applied (live)\n');
});

test('TestConfigSetWritesPolicyTables (summarize.* are unknown keys, dev.30 D4)', T, async () => {
  const { env, ws, cfg } = await w22();
  const set = (...a: string[]) => runPf(['--config', cfg, 'config', 'set', ...a], env);
  const before = readFileSync(cfg, 'utf8');
  let r = await set('summarize.models', 'pi:a,claude:b');
  assert.ok(r.code !== 0 && r.stderr.includes('config: unknown key "summarize.models"'), r.stderr);
  assert.equal(readFileSync(cfg, 'utf8'), before, 'a refused key writes nothing');
  r = await set('memory_policy.alpha.record', '["a, b"]');
  assert.ok(r.code !== 0 && r.stderr.includes('--workspace'), r.stderr);
  r = await set('memory_policy.gamma.record', '["x"]', '--workspace', ws);
  assert.ok(r.code !== 0 && r.stderr.includes('gamma'), r.stderr);
  assert.equal((await set('memory_policy.alpha.record', '["a, b"]', '--workspace', ws)).code, 0);
  assert.equal((await set('memory_policy.default.skip', '[]', '--cwd', ws)).code, 0);
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    assert.deepEqual(loadFileConfig(cfg).memoryPolicy?.get(ws)?.get('alpha')?.record, ['a, b']);
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  r = await runPf(['--config', cfg, 'config', 'unset', 'memory_policy.alpha.record', '--workspace', ws], env);
  assert.equal(r.code, 0, r.stderr);
  const after = readFileSync(cfg, 'utf8');
  assert.ok(!after.includes('a, b') && !after.includes('[summarize]') && after.includes('.default]\nskip = []'), after);
  assert.equal(existsSync(join(ws, '.polyforge.yaml')), false, 'a cli.toml write touched the workspace yaml');
});

/** Go's cellScopeFixture: a Host file and one named Cell file, no station. */
function cellScope(): { env: Record<string, string>; dir: string } {
  const env = hermeticEnv();
  const dir = join(env.XDG_CONFIG_HOME!, 'polyforge');
  mkdirSync(dir);
  writeFileSync(join(dir, 'cli.toml'), 'server = "http://hub-d:1"\napi_key = "kd"\n\n[daemon]\nmax_concurrent_jobs = 2\n', { mode: 0o600 });
  writeFileSync(join(dir, 'cli-alpha.toml'), 'server = "http://hub-a:1"\napi_key = "ka"\n', { mode: 0o600 });
  return { env, dir };
}

test('TestConfigCellScope', T, async () => {
  const { env, dir } = cellScope();
  const host = join(dir, 'cli.toml');
  const hostBefore = readFileSync(host, 'utf8');
  let r = await runPf(['--profile', 'alpha', 'config', 'set', 'cell_max_concurrent_jobs', '1'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(readFileSync(join(dir, 'cli-alpha.toml'), 'utf8').includes('cell_max_concurrent_jobs = 1'));
  // the retired [model] source: set and get refuse naming the retirement, unset deletes an old row in any file
  const alphaPath = join(dir, 'cli-alpha.toml');
  const alphaBefore = readFileSync(alphaPath, 'utf8');
  for (const args of [['set', 'model.source', 'shared-default'], ['get', 'model.source']]) {
    r = await runPf(['--profile', 'alpha', 'config', ...args], env);
    assert.ok(r.code !== 0 && r.stderr.includes('[model] source is retired and never read: every Cell uses the models and credentials set in Settings › Harness'), r.stderr);
  }
  assert.equal(readFileSync(alphaPath, 'utf8'), alphaBefore);
  writeFileSync(alphaPath, alphaBefore + '\n[model]\nsource = "shared-default"\n', { mode: 0o600 });
  r = await runPf(['--profile', 'alpha', 'config', 'unset', 'model.source'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!readFileSync(alphaPath, 'utf8').includes('source ='), readFileSync(alphaPath, 'utf8'));
  r = await runPf(['--profile', 'alpha', 'config', 'set', 'max_concurrent_jobs', '9'], env);
  assert.ok(r.code !== 0 && r.stderr.includes('Host-only') && r.stderr.includes('cli-alpha.toml') && r.stderr.includes('--host'), r.stderr);
  r = await runPf(['config', 'set', 'server', 'http://x:1', '--host'], env);
  assert.ok(r.code !== 0 && r.stderr.includes('Cell key'), r.stderr);
  r = await runPf(['--profile', 'alpha', 'config', 'get', 'server', '--host'], env);
  assert.ok(r.code !== 0 && r.stderr.includes('contradictory'), r.stderr);
  assert.equal(readFileSync(host, 'utf8'), hostBefore);
  r = await runPf(['config', 'set', 'max_concurrent_jobs', '3', '--host'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(readFileSync(host, 'utf8').includes('max_concurrent_jobs = 3'));
  r = await runPf(['--profile', 'alpha', '--json', 'config', 'list'], env);
  const keys = new Set((JSON.parse(r.stdout) as { items: { key: string }[] }).items.map((i) => i.key));
  assert.ok(r.code === 0 && !keys.has('max_concurrent_jobs') && keys.has('cell_max_concurrent_jobs') && !keys.has('model.source'), r.stdout);
});

test('unset capacity keys read back the host resource defaults', T, async () => {
  const env = hermeticEnv();
  const dir = join(env.XDG_CONFIG_HOME!, 'polyforge');
  mkdirSync(dir);
  writeFileSync(join(dir, 'cli.toml'), 'server = "http://hub-d:1"\napi_key = "kd"\n', { mode: 0o600 });
  const want: Record<string, string> = {
    max_concurrent_jobs: String(defaultMaxConcurrentJobs()),
    max_concurrent_bars: String(defaultMaxConcurrentBars()),
    bar_load_threshold: String(defaultBarLoadThreshold()),
  };
  for (const [key, value] of Object.entries(want)) {
    const r = await runPf(['--json', 'config', 'get', key, '--host'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { key, value, source: 'default' });
  }
  writeFileSync(join(dir, 'cli.toml'), 'server = "http://hub-d:1"\napi_key = "kd"\n\n[daemon]\nmax_concurrent_jobs = 3\n', { mode: 0o600 });
  const r = await runPf(['config', 'get', 'max_concurrent_jobs', '--host'], env);
  assert.equal(r.stdout.trim(), 'max_concurrent_jobs = 3 (source: file)');
});

test('TestConfigValidateWholeHostSet', T, async () => {
  const { env, dir } = cellScope();
  let r = await runPf(['config', 'validate'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  writeFileSync(join(dir, 'cli-beta.toml'), 'server = \n', { mode: 0o600 });
  r = await runPf(['config', 'validate'], env);
  assert.ok(r.code !== 0 && r.stdout.includes('cli-beta.toml') && r.stdout.includes('config ok: ' + join(dir, 'cli.toml')), r.stdout);
});

// ---------------------------------------------------------------------------
// verbs_cell_test.go — the four ops (no CLI verb: O1/O-a)

function opCtx(env: Record<string, string>, sock: string): OpContext {
  return {
    hub: {} as AihubClient, engine: udsTransport({ socket: sock }), ...workCalls, profile: '', identity: { user: '', step: '', task: '' },
    env, cwd: '/', now: () => new Date(),
  };
}

/** A GET /profiles answer as the station sends it (cli.ProfilesResponse): a serving default, an invalid, unbound alpha. */
function profilesBody(dir: string): string {
  return JSON.stringify({
    dir,
    profiles: [
      { profile: 'default', file: join(dir, 'cli.toml'), state: 'serving', valid: true, server: 'http://hub-d:1', workspaces: null, running: 0, pending: 0, pending_change: '' },
      { profile: 'alpha', file: join(dir, 'cli-alpha.toml'), state: 'invalid', valid: false, reason: 'bad server', server: 'http://hub-a:1', workspaces: null, execution_disabled: 'unbound', running: 0, pending: 0, pending_change: '' },
    ],
    index: [],
  });
}

test('`pf cell list`: the Host\'s Cell registry, read-only (Go cellList: GET /profiles on the Host face; the migration scripts read it)', T, async () => {
  const { env, dir } = cellScope();
  const body = profilesBody(dir);
  const st = await fakeStation((req, res) => {
    if (req.method === 'GET' && req.path === '/profiles') return json(res, 200, body);
    json(res, 404, '{"code":"DAEMON-404","detail":"no such route"}');
  });
  const live = { ...env, PF_DAEMON_SOCKET: st.sock };
  // --json: the station's answer as is, one line (Go finishAs → emit)
  const asJSON = await runPf(['--json', 'cell', 'list'], live);
  assert.deepEqual(asJSON, { code: 0, stdout: body + '\n', stderr: '' });
  // the human form: Go's "%-16s %-9s %s" line per Cell, its reason and closed execution plane appended
  const human = await runPf(['cell', 'list'], live);
  assert.deepEqual(human, {
    code: 0, stderr: '',
    stdout: 'default          serving   http://hub-d:1\nalpha            invalid   http://hub-a:1  (bad server)  [execution disabled: unbound]\n',
  });
  // --profile does not route it: the registry is the Host's (no X-PF-Profile on the request)
  assert.equal((await runPf(['--profile', 'alpha', '--json', 'cell', 'list'], live)).code, 0);
  assert.deepEqual(st.seen.map((s) => `${s.method} ${s.path} ${String(s.headers['x-pf-profile'] ?? '')}`), ['GET /profiles ', 'GET /profiles ', 'GET /profiles ']);
  // no station answers: the transport failure (Go: the d.do error), exit 1, nothing on stdout — no registry from the files
  const down = await runPf(['--json', 'cell', 'list'], env);
  assert.equal(down.code, 1, down.stderr);
  assert.equal(down.stdout, '');
  assert.ok(down.stderr.startsWith('pf: Get "http://daemon/profiles": dial unix ') && down.stderr.includes('none.sock'), down.stderr);
  // an api key never reaches any output (the Cell files carry kd and ka)
  for (const r of [asJSON, human, down]) assert.ok(!/"k[da]"|\bk[da]\b/.test(r.stdout + r.stderr), r.stdout + r.stderr);
});

test('`pf cell` keeps only `list`: the lifecycle actions have no CLI (O-a) — refused locally, nothing written or sent', T, async () => {
  const { env, dir } = cellScope();
  const st = await fakeStation((_req, res) => json(res, 200, '{"outcomes":[]}'));
  const live = { ...env, PF_DAEMON_SOCKET: st.sock };
  const before = readFileSync(join(dir, 'cli-alpha.toml'), 'utf8');
  for (const action of ['add', 'update', 'repair', 'rotate-key', 'remove', 'cleanup']) {
    const r = await runPf(['cell', action, 'alpha'], live, { stdin: 'k-new\n' });
    assert.deepEqual(r, {
      code: 1, stdout: '',
      stderr: `pf: cell: unknown action "${action}" (only list: Cells are added, changed and removed in the host page's 设置 › AIHub)\n`,
    }, action);
  }
  // `cell add … --server` is a connection override now that no action takes --server
  const add = await runPf(['cell', 'add', 'gamma', '--server', 'http://hub-g:1'], live, { stdin: 'k-new\n' });
  assert.ok(add.code === 1 && add.stderr.startsWith('pf: --server refused:'), add.stderr);
  assert.deepEqual(await runPf(['cell'], live), { code: 1, stdout: '', stderr: 'pf: cell: expected list (see `pf help cell`)\n' });
  assert.deepEqual(st.seen, [], 'a refused action sends nothing');
  assert.equal(existsSync(join(dir, 'cli-gamma.toml')), false);
  assert.equal(readFileSync(join(dir, 'cli-alpha.toml'), 'utf8'), before);
  // the usage: one cell row, list only
  const help = await runPf(['help'], env);
  assert.match(help.stdout, /^ {2}cell {11}Cells of this Host \(one per AIHub profile\): list — read-only; the host page's 设置 › AIHub adds, changes and removes them\n/m);
  assert.deepEqual(await runPf(['help', 'cell'], env), {
    code: 0, stderr: '',
    stdout: "usage: pf cell list\n\nCells of this Host (one per AIHub profile): list — read-only; the host page's 设置 › AIHub adds, changes and removes them\n",
  });
});

test('TestCellRefusedInStepAndTaskMode (over `cell list`: refused DAEMON-403 before anything is sent)', T, async () => {
  const { env } = cellScope();
  const st = await fakeStation((_req, res) => json(res, 200, '{"profiles":[]}'));
  for (const marker of ['PF_WI_ID', 'PF_TASK_ID']) {
    const r = await runPf(['--json', 'cell', 'list'], { ...env, PF_DAEMON_SOCKET: st.sock, [marker]: 'x', PF_DAEMON_ID: 'm-x' });
    assert.ok(r.code !== 0 && r.stderr.includes('DAEMON-403') && r.stdout === '', `${marker}: exit ${r.code} ${r.stderr}`);
  }
  assert.deepEqual(st.seen, []);
});

test('TestCellAddWritesTheFileAndRefusesArgvKeys (op level: the argv-key refusal was the CLI shell)', T, async () => {
  const { env, dir } = cellScope();
  const st = await fakeStation((_req, res) => json(res, 200, { outcomes: [] }));
  const none = opCtx(env, join(dir, 'none.sock'));
  await assert.rejects(hubAdd(none, { profile: 'default', server: 'http://hub-b:1', apiKey: 'kb' }), /reserved/);
  await assert.rejects(hubAdd(none, { profile: 'beta', server: 'http://hub-b:1', apiKey: '  ' }), /an api key is required on stdin — nothing was written/);
  const saved = await hubAdd(none, { profile: 'beta', server: 'http://hub-b:1', apiKey: 'kb\n' });
  assert.equal(saved.applied, null, 'with no station the add waits for the next start');
  assert.equal(saved.path, join(dir, 'cli-beta.toml'));
  assert.equal(readFileSync(saved.path, 'utf8'), 'server = "http://hub-b:1"\napi_key = "kb"\n');
  await assert.rejects(hubAdd(none, { profile: 'beta', server: 'http://hub-b:1', apiKey: 'kb' }), /already exists/);
  const applied = await hubAdd(opCtx(env, st.sock), { profile: 'gamma', server: 'http://hub-g:1', apiKey: 'kg' });
  assert.equal(applied.applied?.toString(), '{"outcomes":[]}');
  assert.deepEqual(st.seen.map((s) => `${s.method} ${s.path} ${s.body}`), ['POST /profiles {"profile":"gamma"}']);
  assert.equal(st.seen[0]!.headers['x-pf-profile'], undefined, 'a Host route carries no Cell stamp');
  assert.equal(existsSync(writeLockDir(applied.path)), false);
});

/** Go's rotateKeyDaemon: verify-key accepts k-good only; POST /profiles answers the pending-drain outcome. */
async function rotateKeyStation(file: string): Promise<{ sock: string; seen: Seen[]; fileAtVerify: () => string }> {
  let atVerify = '';
  const st = await fakeStation((req, res) => {
    if (req.method === 'POST' && req.path.endsWith('/verify-key')) {
      atVerify = readFileSync(file, 'utf8');
      if ((JSON.parse(req.body) as { api_key?: string }).api_key !== 'k-good') {
        return json(res, 409, '{"code":"DAEMON-409","detail":"verify-key: the AIHub did not verify the new api_key (AUTH-401: invalid api key) — an unverified key is never taken; nothing was changed"}');
      }
      return json(res, 200, { profile: req.path.slice('/profiles/'.length, -'/verify-key'.length), user: 'usr_1' });
    }
    if (req.method === 'POST' && req.path === '/profiles') {
      return json(res, 200, { outcomes: [{ key: 'api_key', class: 'connection-change', status: 'pending-drain', detail: 'pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle' }] });
    }
    json(res, 404, '{"code":"DAEMON-404","detail":"no route"}');
  });
  return { sock: st.sock, seen: st.seen, fileAtVerify: () => atVerify };
}

test('TestCellRotateKeyVerifiesThenWritesAndApplies (op level)', T, async () => {
  for (const tc of [{ profile: 'alpha', file: 'cli-alpha.toml', old: 'api_key = "ka"' }, { profile: 'default', file: 'cli.toml', old: 'api_key = "kd"' }]) {
    const { env, dir } = cellScope();
    const path = join(dir, tc.file);
    const st = await rotateKeyStation(path);
    const res = await hubRotateKey(opCtx(env, st.sock), { profile: tc.profile, apiKey: 'k-good\n' });
    assert.ok(st.fileAtVerify().includes(tc.old), 'the file changed before the verification');
    const raw = readFileSync(path, 'utf8');
    assert.ok(raw.includes('api_key = "k-good"') && !raw.includes(tc.old), raw);
    assert.deepEqual(st.seen.map((s) => `${s.method} ${s.path}`), [`POST /profiles/${tc.profile}/verify-key`, 'POST /profiles']);
    assert.deepEqual(res, {
      profile: tc.profile, path, hub_user: 'usr_1', status: 'pending-drain',
      detail: 'pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle',
      outcomes: [{ key: 'api_key', class: 'connection-change', status: 'pending-drain', detail: 'pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle' }],
    });
    assert.ok(!JSON.stringify(res).includes('k-good'), 'the key never reaches the answer');
  }
});

test('TestCellRotateKeyRefusalsKeepTheOldKey (op level)', T, async () => {
  const cases: { name: string; profile: string; key: string; station: boolean; want: RegExp; calls: string[] }[] = [
    { name: 'unverified', profile: 'alpha', key: 'k-bad\n', station: true, want: /^DAEMON-409: verify-key/, calls: ['POST /profiles/alpha/verify-key'] },
    { name: 'no-daemon', profile: 'alpha', key: 'k-good\n', station: false, want: /^DAEMON-410: cell rotate-key: no daemon answers \(.*\), so the new api key cannot be verified against Cell alpha's AIHub identity — nothing was written; start the station \(the host's service manager runs it\) and retry$/, calls: [] },
    { name: 'empty-stdin', profile: 'alpha', key: '', station: true, want: /required on stdin/, calls: [] },
    { name: 'blank-stdin', profile: 'alpha', key: '  \n', station: true, want: /required on stdin/, calls: [] },
    { name: 'unknown-cell', profile: 'ghost', key: 'k-good\n', station: true, want: /^DAEMON-404: unknown profile "ghost"/, calls: [] },
    { name: 'invalid-name', profile: '../alpha', key: 'k-good\n', station: true, want: /^DAEMON-404: unknown profile "\.\.\/alpha"/, calls: [] },
  ];
  for (const tc of cases) {
    const { env, dir } = cellScope();
    const path = join(dir, 'cli-alpha.toml');
    const before = readFileSync(path, 'utf8');
    const st = await rotateKeyStation(path);
    let err: Error | undefined;
    try {
      await hubRotateKey(opCtx(env, tc.station ? st.sock : join(dir, 'none.sock')), { profile: tc.profile, apiKey: tc.key });
    } catch (e) {
      err = e as Error;
    }
    assert.match(err?.message ?? '(no refusal)', tc.want, tc.name);
    assert.equal(readFileSync(path, 'utf8'), before, `${tc.name}: a refusal changed the Cell's file`);
    assert.deepEqual(st.seen.map((s) => `${s.method} ${s.path}`), tc.calls, tc.name);
    assert.ok(!/k-(bad|good)/.test(err!.message), `${tc.name}: the key leaked into the refusal`);
  }
});

test('cellList and cellRemove: the Host routes, the file removed under the writer lock, default refused', T, async () => {
  const { env, dir } = cellScope();
  writeFileSync(join(dir, 'cli-beta.toml'), 'server = "http://hub-b:1"\napi_key = "kb"\n', { mode: 0o600 });
  const betaBefore = readFileSync(join(dir, 'cli-beta.toml'));
  const removed = (p: string) => `{"outcomes":[{"key":"cell ${p}","class":"","status":"removed","detail":"its file is gone; the state dir is kept"}]}`;
  // the station answers POST /profiles the way applyProfile does: a Cell whose file is gone is removed (Go lifecycle.go:263-270)
  const st = await fakeStation((req, res) => {
    if (req.method === 'GET' && req.path === '/profiles') return json(res, 200, '{"profiles":[{"profile":"default","state":"ready","server":"http://hub-d:1"}]}');
    if (req.method === 'POST' && req.path === '/profiles' && req.body === '{"profile":"alpha"}') {
      assert.equal(existsSync(join(dir, 'cli-alpha.toml')), false, 'the file is gone before the Host applies the removal');
      return json(res, 200, removed('alpha'));
    }
    json(res, 409, '{"code":"DAEMON-409","detail":"Cell \\"beta\\" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed"}');
  });
  const ctx = opCtx(env, st.sock);
  assert.equal((await hubList(ctx, {})).toString(), '{"profiles":[{"profile":"default","state":"ready","server":"http://hub-d:1"}]}');
  await assert.rejects(hubRemove(ctx, { profile: 'default' }), /the default Cell cannot be removed/);
  const r = await hubRemove(ctx, { profile: 'alpha' });
  assert.equal(r.path, join(dir, 'cli-alpha.toml'));
  assert.equal(existsSync(r.path), false);
  assert.equal(r.raw.toString(), removed('alpha'));
  // a Cell that holds work: the Host refuses and the file is back byte for byte (nothing was removed, like Go's DELETE)
  await assert.rejects(hubRemove(ctx, { profile: 'beta' }), (e: Error) => asPfError(e)?.code === 'DAEMON-409' && /nothing was removed/.test(e.message));
  assert.deepEqual(readFileSync(join(dir, 'cli-beta.toml')), betaBefore);
  assert.deepEqual(st.seen.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path} ${s.body}`),
    ['POST /profiles {"profile":"alpha"}', 'POST /profiles {"profile":"beta"}']);
  // no station: nothing removed either
  await assert.rejects(hubRemove(opCtx(env, join(dir, 'none.sock')), { profile: 'beta' }), /none\.sock/);
  assert.deepEqual(readFileSync(join(dir, 'cli-beta.toml')), betaBefore);
  assert.equal(existsSync(join(dir, 'cli.toml')), true);
});
