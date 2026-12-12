// envs: a step's deploy (`pf step env deploy`) over a fake AIHub and a real repository — it deploys the work item's
// own commits and records the outcome on it; the answer carries the outcome and the redacted tail, never a value or a
// host path. A production environment is refused, a host lacking the values skips (naming them, running nothing), a
// shared environment runs deploy, health and e2e under the project's lease of kind env and is torn down whatever came
// of it, and a lease another run holds answers busy without running anything. The step verb takes the work item from
// the caller's token and the commits from the capsule's clones.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { type api } from '../../../contract/index.ts';
import { PfError, asPfError } from '@polyforge/kernel';
import { EnvDeployAttr, EnvLeaseKind, deployForStep, setHostValue, type EnvsContext } from '../../src/envs/index.ts';
import { capsuleCommits, envVerb } from '../../src/step/index.ts';
import type { StepCall } from '../../src/step/index.ts';

const T = { timeout: 60_000 };
const TOKEN = 'tok-' + 'Wm73'.repeat(6);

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

const step = (name: string, extra = '') => ({ run: `echo "${name} with $DEPLOY_TOKEN"; cat marker.txt >> "$OUT_DIR/${name}.txt"${extra}`, timeout_minutes: 1 });

function decl(kind: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    format: 'pf-env/1', kind,
    deploy: step('deploy'),
    vars: [{ name: 'OUT_DIR', purpose: 'where the fake deploy writes' }],
    credentials: [{ name: 'DEPLOY_TOKEN', purpose: 'the fake deploy key' }],
    ...over,
  });
}

class Hub {
  attrs: Record<string, unknown> = {};
  leases: { verb: string; kind: string; req: api.LeaseAcquire }[] = [];
  held: string | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  async getProject() {
    return Buffer.from(JSON.stringify({ name: 'p', repos: [{ name: 'app', url: this.url }] }));
  }
  async getWorkItem(_id: string) {
    return { id: 'wi_1', slug: 'p#1', project: 'p', attrs: { ...this.attrs } } as unknown as api.WorkItem & { id: string };
  }
  async writeAttrs(_id: string, req: api.AttrsWriteRequest) {
    this.attrs[req.key] = JSON.parse(String((req.value as { text: string }).text));
    return {} as api.WorkItem;
  }
  async acquireLease(kind: string, req: api.LeaseAcquire) {
    this.leases.push({ verb: 'acquire', kind, req });
    if (this.held !== null) {
      throw new PfError('CORE-409', 'held', new GoRawJSON(JSON.stringify({ reason: 'LEASE_HELD', machine_id: this.held, expires_at: '2026-12-08T10:00:00Z' })));
    }
    return { kind, key: req.key, request_id: req.request_id, status: 'granted', token: 'lease-tok' } as api.LeaseGrant;
  }
  async renewLease(kind: string, req: api.LeaseAcquire) {
    this.leases.push({ verb: 'renew', kind, req });
    return {} as api.LeaseGrant;
  }
  async releaseLease(kind: string, req: api.LeaseAcquire) {
    this.leases.push({ verb: 'release', kind, req });
    return {} as api.LeaseGrant;
  }
}

function world(declText: string) {
  const root = mkdtempSync(join(tmpdir(), 'pf-envs-step-'));
  const origin = join(root, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  const main = commit(origin, { 'marker.txt': 'main\n', '.polyforge/envs/dev.json': declText }, 'declare');
  git(origin, 'checkout', '-q', '-b', 'topic');
  const topic = commit(origin, { 'marker.txt': 'topic\n' }, 'the work item');
  git(origin, 'checkout', '-q', 'main');
  const out = join(root, 'out');
  mkdirSync(out);
  const hub = new Hub('file://' + origin);
  const c: EnvsContext = {
    dataDir: join(root, 'data'), configDir: join(root, 'config'), hub, projects: () => ['p'], machineID: () => 'm-test',
    env: { PATH: process.env.PATH, HOME: root, PF_STEP_TOKEN: 'pfst_leak' }, log: () => {}, now: () => new Date(),
  };
  return { root, origin, main, topic, out, hub, c, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function configured(w: ReturnType<typeof world>) {
  await setHostValue(w.c.configDir, 'p', 'dev', 'vars', 'OUT_DIR', w.out);
  await setHostValue(w.c.configDir, 'p', 'dev', 'credentials', 'DEPLOY_TOKEN', TOKEN);
}

const read = (w: ReturnType<typeof world>, name: string) => (existsSync(join(w.out, `${name}.txt`)) ? readFileSync(join(w.out, `${name}.txt`), 'utf8') : '');

test("step deploy: a personal environment at the work item's commit, recorded on it; the answer carries no value or host path", T, async () => {
  const w = world(decl('personal'));
  try {
    await configured(w);
    const ans = await deployForStep(w.c, { wi: 'p#1', env: 'dev', commits: { app: w.topic } });
    assert.equal(ans.result, 'ok', JSON.stringify(ans));
    assert.equal(ans.commit, w.topic);
    assert.equal(read(w, 'deploy'), 'topic\n', "it deployed the work item's commit, not the default branch");
    assert.deepEqual(Object.keys(ans).sort(), ['commit', 'detail', 'env', 'evidence', 'exit', 'kind', 'log_tail', 'repo', 'result', 'step']);
    const text = JSON.stringify(ans);
    assert.ok(!text.includes(TOKEN) && !text.includes(w.root), text);
    assert.match(ans.log_tail, /deploy with \[masked credential\]/);
    const ev = w.hub.attrs[EnvDeployAttr] as Record<string, string>[];
    assert.deepEqual([ev.length, ev[0]!.env, ev[0]!.commit, ev[0]!.result, ev[0]!.kind], [1, 'dev', w.topic, 'ok', 'personal']);
    assert.equal(w.hub.leases.length, 0, 'a personal environment takes no lease');
  } finally {
    w.cleanup();
  }
});

test('step deploy: production is refused; a host without the values skips, naming them, running nothing', T, async () => {
  const p = world(decl('production'));
  try {
    await configured(p);
    await assert.rejects(deployForStep(p.c, { wi: 'p#1', env: 'dev', commits: {} }), (e) => /only through the release/.test(String(asPfError(e)?.detail)));
    assert.equal(read(p, 'deploy'), '');
  } finally {
    p.cleanup();
  }
  const w = world(decl('personal'));
  try {
    await setHostValue(w.c.configDir, 'p', 'dev', 'vars', 'OUT_DIR', w.out);
    const ans = await deployForStep(w.c, { wi: 'p#1', env: 'dev', commits: {} });
    assert.equal(ans.result, 'skipped');
    assert.match(ans.detail, /not configured on this host \(machine m-test\), skipped: missing credential DEPLOY_TOKEN/);
    assert.ok(!ans.detail.includes(w.out), 'a set value is not named');
    assert.equal(read(w, 'deploy'), '');
    assert.equal(w.hub.attrs[EnvDeployAttr], undefined, 'nothing ran, nothing recorded');
  } finally {
    w.cleanup();
  }
});

test('step deploy: a shared environment runs deploy, health and e2e under its lease and is torn down even when e2e fails', T, async () => {
  const w = world(decl('shared', { health: step('health'), e2e: step('e2e', '; exit 3'), teardown: { run: 'cat marker.txt >> "$OUT_DIR/teardown.txt"' } }));
  try {
    await configured(w);
    const ans = await deployForStep(w.c, { wi: 'p#1', env: 'dev', commits: { app: w.topic } });
    assert.deepEqual([ans.result, ans.step, ans.exit, ans.kind], ['failed', 'e2e', 3, 'shared'], JSON.stringify(ans));
    assert.match(ans.detail, /^e2e exited 3$/);
    for (const s of ['deploy', 'health', 'e2e', 'teardown']) assert.equal(read(w, s), 'topic\n', `${s} ran once at the commit`);
    assert.deepEqual(w.hub.leases.map((l) => [l.verb, l.kind, l.req.key, l.req.project]), [['acquire', EnvLeaseKind, 'dev', 'p'], ['release', EnvLeaseKind, 'dev', 'p']]);
    assert.equal((w.hub.leases[1]!.req as { token?: string }).token, 'lease-tok', 'the release names the grant');
  } finally {
    w.cleanup();
  }
});

test('step deploy: a shared environment another run holds answers busy, naming the holder, and runs nothing', T, async () => {
  const w = world(decl('shared', { e2e: step('e2e') }));
  try {
    await configured(w);
    w.hub.held = 'm-other';
    const ans = await deployForStep(w.c, { wi: 'p#1', env: 'dev', commits: {} });
    assert.equal(ans.result, 'busy');
    assert.match(ans.detail, /held by machine m-other until 2026-12-08T10:00:00Z/);
    assert.equal(read(w, 'deploy'), '');
    assert.deepEqual(w.hub.leases.map((l) => l.verb), ['acquire']);
  } finally {
    w.cleanup();
  }
});

test("the step verb: the caller's work item and the capsule clones' HEADs; another env verb is refused", T, async () => {
  const w = world(decl('personal'));
  try {
    const capsule = join(w.root, 'capsule');
    mkdirSync(join(capsule, 'repos'), { recursive: true });
    execFileSync('git', ['clone', '-q', '--branch', 'topic', w.origin, join(capsule, 'repos', 'app')]);
    mkdirSync(join(capsule, 'repos', 'not-a-clone'));
    assert.deepEqual(await capsuleCommits(capsule), { app: w.topic });
    const asked: unknown[] = [];
    const sc = {
      j: { wi: 'wi_token', capsuleDir: capsule },
      cell: { envDeploy: async (req: unknown) => (asked.push(req), { env: 'dev', kind: 'personal', repo: 'app', commit: w.topic, result: 'ok', step: 'deploy', exit: 0, detail: 'deploy passed', log_tail: '', evidence: '' }) },
    } as unknown as StepCall;
    const ans = await envVerb(sc, 'deploy', new GoRawJSON(JSON.stringify({ env: 'dev' })));
    assert.equal(ans.status, 200);
    assert.deepEqual(asked, [{ wi: 'wi_token', env: 'dev', commits: { app: w.topic } }]);
    assert.equal(JSON.parse(ans.body.toString()).result, 'ok');
    assert.equal((await envVerb(sc, 'list', undefined)).status, 400);
    await assert.rejects(envVerb(sc, 'deploy', new GoRawJSON(JSON.stringify({ wi: 'other', env: 'dev' }))), /unknown field "wi"/, "the work item is never the request's");
  } finally {
    w.cleanup();
  }
});
