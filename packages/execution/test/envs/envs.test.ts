// envs: a declared personal environment deployed by the station over a fake AIHub and a real repository — the
// credential reaches the deploy's process (its sha256 lands outside the checkout) and nowhere else: not the answer,
// the log file, the record or the work item's evidence; the deploy's environment is the allowlist plus the declared
// values, never a token or an AIHub key the station holds. A missing value is refused by name, a shared or production
// environment is refused, a failing health check fails the run, a second deploy of one environment waits for the
// first, a host file others can read is refused, and a record a killed station left running is marked interrupted
// with its process group killed. The routes refuse an agent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { api } from '../../../contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import {
  ENVS_ROUTES, EnvDeployAttr, RunMarkerVar, deployEnv, listEnvs, readHostValues, readRecord, recoverDeploys, redact, setHostValue, showEnv,
  writeRecordSync, type EnvsContext,
} from '../../src/envs/index.ts';
import type { RouteRequest } from '../../../../apps/station/src/routes/index.ts';

const T = { timeout: 60_000 };
const TOKEN = 'tok-' + 'Zq81'.repeat(6);

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
}

function commit(dir: string, files: Record<string, string>, msg: string): string {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

const deployScript = [
  'printf %s "$DEPLOY_TOKEN" | sha256sum | cut -d" " -f1 > "$OUT_DIR/token.sha"',
  'env | sort > "$OUT_DIR/env.txt"',
  'pwd > "$OUT_DIR/cwd.txt"',
  'cat marker.txt > "$OUT_DIR/marker.txt"',
  'echo "deploying with $DEPLOY_TOKEN to $OUT_DIR"',
].join('; ');

function decl(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    format: 'pf-env/1', kind: 'personal',
    deploy: { run: deployScript, timeout_minutes: 1 },
    vars: [{ name: 'OUT_DIR', purpose: 'where the fake deploy writes' }],
    credentials: [{ name: 'DEPLOY_TOKEN', purpose: 'the fake deploy key' }],
    ...over,
  });
}

class Hub {
  attrs: Record<string, unknown> = {};
  writes: api.AttrsWriteRequest[] = [];
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  async getProject() {
    return Buffer.from(JSON.stringify({ name: 'p', repos: [{ name: 'app', url: this.url }] }));
  }
  async getWorkItem(id: string) {
    return { id: 'wi_1', slug: 'p#1', project: 'p', attrs: { ...this.attrs } } as unknown as api.WorkItem & { id: string };
  }
  async writeAttrs(_id: string, req: api.AttrsWriteRequest) {
    this.writes.push(req);
    this.attrs[req.key] = JSON.parse(String((req.value as { text: string }).text));
    return {} as api.WorkItem;
  }
}

function world(files: Record<string, string> = { '.polyforge/envs/dev.json': decl() }) {
  const root = mkdtempSync(join(tmpdir(), 'pf-envs-st-'));
  const origin = join(root, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  const head = commit(origin, { 'marker.txt': 'tree of the commit\n', ...files }, 'declare');
  const out = join(root, 'out');
  mkdirSync(out);
  const hub = new Hub('file://' + origin);
  const logs: string[] = [];
  const c: EnvsContext = {
    dataDir: join(root, 'data'), configDir: join(root, 'config'), hub, projects: () => ['p'], machineID: () => 'm-test',
    env: { PATH: process.env.PATH, HOME: root, PF_STEP_TOKEN: 'pfst_leak', PF_API_KEY: 'pf_leak', POLYFORGE_DATA_DIR: '/leak' },
    log: (l) => logs.push(l), now: () => new Date(),
  };
  return { root, origin, head, out, hub, logs, c, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function configured(w: ReturnType<typeof world>) {
  await setHostValue(w.c.configDir, 'p', 'dev', 'vars', 'OUT_DIR', w.out);
  await setHostValue(w.c.configDir, 'p', 'dev', 'credentials', 'DEPLOY_TOKEN', TOKEN);
}

/** Every file under dir, read whole (what a leak search covers). */
function allText(dir: string): string {
  let s = '';
  if (!existsSync(dir)) return s;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) s += readFileSync(join(e.parentPath, e.name), 'latin1');
  }
  return s;
}

test('deploy: the credential reaches the deploy process only; the answer, log, record and evidence never carry it', T, async () => {
  const w = world();
  try {
    await configured(w);
    for (const k of ['vars', 'credentials']) {
      assert.equal(statSync(join(w.c.configDir, 'envs', `p.dev.${k}`)).mode & 0o777, 0o600);
    }
    const ans = await deployEnv(w.c, { project: '', env: 'dev', commit: '', wi: 'p#1' });
    assert.equal(ans.record.result, 'ok', JSON.stringify(ans));
    assert.equal(ans.record.commit, w.head);
    // ① the process had the credential: its hash, written outside the checkout
    assert.equal(readFileSync(join(w.out, 'token.sha'), 'utf8').trim(), createHash('sha256').update(TOKEN).digest('hex'));
    assert.equal(readFileSync(join(w.out, 'marker.txt'), 'utf8'), 'tree of the commit\n', 'it ran in a checkout of the commit');
    const env = readFileSync(join(w.out, 'env.txt'), 'utf8');
    for (const leak of ['PF_STEP_TOKEN', 'PF_API_KEY', 'POLYFORGE_DATA_DIR']) assert.ok(!env.includes(leak), `${leak} must not reach the deploy`);
    assert.match(env, /^PF_ENV=dev$/m);
    assert.match(env, new RegExp(`^PF_ENV_COMMIT=${w.head}$`, 'm'));
    // ② nowhere else
    const answer = JSON.stringify(ans);
    assert.ok(!answer.includes(TOKEN), answer);
    assert.match(ans.log_tail, /deploying with \[masked credential\] to /);
    assert.ok(!allText(join(w.c.dataDir, 'envs')).includes(TOKEN), 'the data dir (log, record, cache) carries no credential');
    assert.ok(!w.logs.join('\n').includes(TOKEN));
    assert.equal(readFileSync(ans.record.log, 'utf8').includes('[masked credential]'), true);
    assert.equal(statSync(ans.record.log).mode & 0o777, 0o600);
    // the evidence: env, kind, commit, result, at, machine — no address, value or log path
    const ev = w.hub.attrs[EnvDeployAttr] as Record<string, string>[];
    assert.equal(ev.length, 1);
    assert.deepEqual(Object.keys(ev[0]!).sort(), ['at', 'commit', 'env', 'kind', 'machine', 'result']);
    assert.deepEqual([ev[0]!.env, ev[0]!.kind, ev[0]!.commit, ev[0]!.result, ev[0]!.machine], ['dev', 'personal', w.head, 'ok', 'm-test']);
    const sent = JSON.stringify(w.hub.writes);
    for (const leak of [TOKEN, w.out, ans.record.log]) assert.ok(!sent.includes(leak), `the AIHub write carries ${leak}`);
    assert.ok(!existsSync(join(w.c.dataDir, 'envs', 'run', ans.record.run)), 'the checkout is gone');
    assert.equal(ans.evidence, `recorded on p#1 (attrs ${EnvDeployAttr})`);
    // the evidence keeps the newest 20
    for (let i = 0; i < 21; i++) await deployEnv(w.c, { project: '', env: 'dev', commit: '', wi: 'p#1' });
    assert.equal((w.hub.attrs[EnvDeployAttr] as unknown[]).length, 20);
  } finally {
    w.cleanup();
  }
});

test('deploy: a missing value is refused by name before anything runs', T, async () => {
  const w = world();
  try {
    await setHostValue(w.c.configDir, 'p', 'dev', 'vars', 'OUT_DIR', w.out);
    await assert.rejects(deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' }), (err) => {
      const pe = asPfError(err)!;
      assert.equal(pe.code, 'DAEMON-409');
      assert.match(pe.message, /env dev: missing credential DEPLOY_TOKEN \(set with pf ops envs credential set dev <NAME>/);
      assert.ok(!pe.message.includes('OUT_DIR'), 'a set variable is not named');
      return true;
    });
    assert.equal(existsSync(join(w.out, 'token.sha')), false);
    assert.equal(await readRecord(w.c.dataDir, 'p', 'dev'), null, 'no run was recorded');
    const rows = await listEnvs(w.c, 'p');
    assert.deepEqual(rows.map((r) => [r.name, r.kind, r.vars.map((v) => v.set), r.credentials.map((v) => v.set)]), [['dev', 'personal', [true], [false]]]);
  } finally {
    w.cleanup();
  }
});

test('deploy: only a personal environment deploys; a declaration carrying a secret is refused', T, async () => {
  const w = world({
    '.polyforge/envs/shared.json': decl({ kind: 'shared' }),
    '.polyforge/envs/prod.json': decl({ kind: 'production' }),
    '.polyforge/envs/leaky.json': decl({ deploy: { run: 'echo ghp_' + 'a'.repeat(36), timeout_minutes: 1 } }),
  });
  try {
    for (const [env, re] of [['shared', /is shared: only a personal environment/], ['prod', /is production: .*only through the release/], ['leaky', /is refused: .*secret-shaped/], ['nope', /no repository of p declares it/]] as const) {
      await assert.rejects(deployEnv(w.c, { project: 'p', env, commit: '', wi: '' }), (err) => (assert.match(asPfError(err)!.message, re), true));
    }
    const leaky = (await listEnvs(w.c, 'p')).find((r) => r.name === 'leaky')!;
    assert.equal(leaky.kind, '');
    assert.ok(!JSON.stringify(leaky).includes('ghp_a'), 'a refusal never repeats the literal');
  } finally {
    w.cleanup();
  }
});

test('deploy: a failing health check fails the run; --commit deploys that commit; show names the commands', T, async () => {
  const w = world({ '.polyforge/envs/dev.json': decl({ health: { run: 'echo unhealthy; exit 3', timeout_minutes: 1 } }) });
  try {
    await configured(w);
    const ans = await deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' });
    assert.deepEqual([ans.record.result, ans.record.step, ans.record.exit, ans.record.detail], ['failed', 'health', 3, 'health exited 3']);
    assert.match(ans.log_tail, /== deploy\n[\s\S]*== health\nunhealthy/);
    const first = w.head;
    commit(w.origin, { 'marker.txt': 'second\n', '.polyforge/envs/dev.json': decl() }, 'next');
    const old = await deployEnv(w.c, { project: 'p', env: 'dev', commit: first.slice(0, 12), wi: '' });
    assert.equal(old.record.commit, first);
    assert.equal(readFileSync(join(w.out, 'marker.txt'), 'utf8'), 'tree of the commit\n');
    const now = await deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' });
    assert.deepEqual([now.record.result, readFileSync(join(w.out, 'marker.txt'), 'utf8')], ['ok', 'second\n']);
    const shown = await showEnv(w.c, 'p', 'dev');
    assert.equal(shown.deploy, deployScript);
    assert.equal(shown.last?.result, 'ok');
  } finally {
    w.cleanup();
  }
});

test('deploy: one environment deploys once at a time on a host', T, async () => {
  const w = world({ '.polyforge/envs/dev.json': decl({ deploy: { run: 'while [ ! -f "$OUT_DIR/go" ]; do sleep 0.05; done', timeout_minutes: 1 } }) });
  try {
    await configured(w);
    const first = deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' });
    for (let i = 0; i < 200 && !((await readRecord(w.c.dataDir, 'p', 'dev'))?.pgid ?? 0); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await readRecord(w.c.dataDir, 'p', 'dev'))?.result, 'running');
    await assert.rejects(deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' }), /being deployed on this host already/);
    writeFileSync(join(w.out, 'go'), '');
    assert.equal((await first).record.result, 'ok');
  } finally {
    w.cleanup();
  }
});

test('host values: 0600 files only; a value never shows in a refusal', T, async () => {
  const w = world();
  try {
    await configured(w);
    const path = join(w.c.configDir, 'envs', 'p.dev.credentials');
    assert.deepEqual(await readHostValues(w.c.configDir, 'p', 'dev', 'credentials'), { DEPLOY_TOKEN: TOKEN });
    chmodSync(path, 0o644);
    await assert.rejects(readHostValues(w.c.configDir, 'p', 'dev', 'credentials'), (err) => {
      assert.match(asPfError(err)!.message, /readable by others \(mode 644\)/);
      assert.ok(!asPfError(err)!.message.includes(TOKEN));
      return true;
    });
    await assert.rejects(deployEnv(w.c, { project: 'p', env: 'dev', commit: '', wi: '' }), /readable by others/);
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ DEPLOY_TOKEN: 7, OTHER: TOKEN }), { mode: 0o600 });
    await assert.rejects(readHostValues(w.c.configDir, 'p', 'dev', 'credentials'), (err) => (assert.ok(!asPfError(err)!.message.includes(TOKEN)), true));
    await setHostValue(w.c.configDir, 'p', 'dev', 'vars', 'OUT_DIR', '');
    assert.deepEqual(await readHostValues(w.c.configDir, 'p', 'dev', 'vars'), {});
    await assert.rejects(setHostValue(w.c.configDir, '../x', 'dev', 'vars', 'A1', 'v'), /no project name/);
    await assert.rejects(setHostValue(w.c.configDir, 'p', 'Dev', 'vars', 'A1', 'v'), /environment "Dev" wants/);
  } finally {
    w.cleanup();
  }
});

test('recoverDeploys: a running record becomes interrupted, its process group killed; a record of another run is left alone', T, async () => {
  const w = world();
  try {
    const run = 'env_' + 'a'.repeat(16);
    const p = spawn('/bin/sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH, [RunMarkerVar]: run } });
    const base = { project: 'p', kind: 'personal', repo: 'app', commit: 'c'.repeat(40), wi: '', step: 'deploy', exit: null, detail: '', started_at: '', ended_at: '', log: '' };
    writeRecordSync(w.c.dataDir, { ...base, run, env: 'dev', result: 'running', pgid: p.pid! });
    writeRecordSync(w.c.dataDir, { ...base, run: 'env_other', env: 'old', result: 'ok', pgid: 0 });
    const gone = new Promise((r) => p.on('exit', r));
    const changed = await recoverDeploys(w.c.dataDir, new Date('2026-12-08T09:00:00Z'), (l) => w.logs.push(l));
    assert.deepEqual(changed.map((r) => [r.env, r.result]), [['dev', 'interrupted']]);
    await gone;
    const rec = (await readRecord(w.c.dataDir, 'p', 'dev'))!;
    assert.equal(rec.result, 'interrupted');
    assert.match(rec.detail, /the station stopped during deploy; it is not run again by itself$/);
    assert.equal((await readRecord(w.c.dataDir, 'p', 'old'))!.result, 'ok');
    assert.equal((await recoverDeploys(w.c.dataDir, new Date(), () => {})).length, 0, 'a second start changes nothing');
  } finally {
    w.cleanup();
  }
});

test('redact: credential values (each line of a multi-line one), then secret shapes', T, () => {
  const out = redact(`a ${TOKEN} b\nline-one-of-key\nghp_${'b'.repeat(36)}\n`, [TOKEN, 'line-one-of-key\nline-two']);
  assert.ok(!out.includes(TOKEN) && !out.includes('line-one-of-key') && !out.includes('ghp_b'), out);
});

test('routes: an agent neither reads nor drives the environments', T, async () => {
  for (const r of ENVS_ROUTES.filter((x) => x.method === 'GET')) {
    const h = r.handler({ context: () => { throw new Error('not reached'); } });
    const req = { method: 'GET', path: r.path, rawQuery: '', params: {}, headers: {}, body: new Uint8Array(), cell: null, signal: new AbortController().signal,
      identity: { kind: 'step', claims: { cell: 'default', wi: 'wi_1', step: 'build', round: 1, spawnN: 1, kind: 'step' } } } as unknown as RouteRequest;
    const res = await h(req);
    assert.equal(res.status, 403);
  }
  assert.deepEqual(ENVS_ROUTES.map((r) => `${r.method} ${r.path}`), ['GET /ops/envs', 'GET /ops/envs/show', 'POST /ops/envs/set', 'POST /ops/envs/credential', 'POST /ops/envs/deploy']);
});
