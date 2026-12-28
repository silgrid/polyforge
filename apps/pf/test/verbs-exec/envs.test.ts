import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CliContext } from '../../src/kernel/context.ts';
import { ExitStatus } from '../../src/kernel/command.ts';
import type { EngineRequest, EngineResponse, EngineTransport } from '@polyforge/contract/host';
import { opsEnvs } from '../../src/verbs/exec/envs.ts';

const T = { timeout: 10_000 };

function fakeEngine(replies: Record<string, { status: number; body: unknown }>): EngineTransport & { seen: { method: string; path: string; body: string }[] } {
  const seen: { method: string; path: string; body: string }[] = [];
  return {
    seen,
    async request(req: EngineRequest): Promise<EngineResponse> {
      seen.push({ method: req.method, path: req.path, body: req.body ? Buffer.from(req.body).toString('utf8') : '' });
      const r = replies[`${req.method} ${req.path.split('?')[0]}`] ?? { status: 404, body: { code: 'DAEMON-404', detail: 'no' } };
      return { status: r.status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(r.body)) };
    },
  };
}

function cliOf(engine: EngineTransport, stdin = '') {
  let out = '';
  const timeouts: (number | undefined)[] = [];
  const cli = {
    bindProject() {}, bindRef() {}, engine: async (timeoutMs?: number) => { timeouts.push(timeoutMs); return engine; },
    json: false,
    stdout: { write: (s: string | Uint8Array) => ((out += String(s)), true) },
    stderr: { write: () => true },
    stdin: { readAll: () => Buffer.from(stdin) },
    cwd: '/',
  } as unknown as CliContext;
  return { cli, out: () => out, timeouts };
}

const record = (result: string) => ({ record: { env: 'dev', project: 'p', commit: 'c'.repeat(40), result, detail: `deploy ${result}`, log: '/data/envs/logs/x.log', started_at: '', ended_at: 'now' }, log_tail: 'deploying with [masked credential]\n', evidence: '' });

test('ops envs credential set: the value comes from stdin into the body, never from argv', T, async () => {
  const e = fakeEngine({ 'POST /ops/envs/credential': { status: 200, body: { detail: 'credential DEPLOY_TOKEN of p/dev set on this host' } } });
  const c = cliOf(e, 's3cret-value\n');
  await opsEnvs(c.cli, ['credential', 'set', 'dev', 'DEPLOY_TOKEN', '--project', 'p']);
  assert.deepEqual(JSON.parse(e.seen[0]!.body), { env: 'dev', name: 'DEPLOY_TOKEN', value: 's3cret-value', project: 'p' });
  assert.equal(c.out(), 'credential DEPLOY_TOKEN of p/dev set on this host\n');
  await assert.rejects(opsEnvs(cliOf(e).cli, ['credential', 'set', 'dev', 'DEPLOY_TOKEN=x']), /read from stdin, never from the command line/);
  assert.equal(e.seen.length, 1);
});

test('ops envs set / list / show: the requests', T, async () => {
  const row = { name: 'dev', repo: 'app', kind: 'personal', problems: [], warnings: [], vars: [{ name: 'OUT_DIR', purpose: 'x', set: true }], credentials: [{ name: 'DEPLOY_TOKEN', purpose: 'y', set: false }], last: null };
  const e = fakeEngine({
    'POST /ops/envs/set': { status: 200, body: { detail: 'variable OUT_DIR of p/dev set on this host' } },
    'GET /ops/envs': { status: 200, body: { project: 'p', envs: [row] } },
    'GET /ops/envs/show': { status: 200, body: { project: 'p', env: { ...row, deploy: './deploy.sh', health: '' } } },
  });
  await opsEnvs(cliOf(e).cli, ['set', 'dev', 'OUT_DIR=/srv/a=b']);
  assert.deepEqual(JSON.parse(e.seen[0]!.body), { env: 'dev', name: 'OUT_DIR', value: '/srv/a=b' });
  const l = cliOf(e);
  await opsEnvs(l.cli, ['--project=p']);
  assert.equal(e.seen[1]!.path, '/ops/envs?project=p');
  assert.match(l.out(), /^dev\s+personal\s+app\s+never deployed on this host\n\s+variable OUT_DIR set\n\s+credential DEPLOY_TOKEN MISSING\n$/);
  const s = cliOf(e);
  await opsEnvs(s.cli, ['show', 'dev']);
  assert.equal(e.seen[2]!.path, '/ops/envs/show?env=dev');
  assert.match(s.out(), /deploy: \.\/deploy\.sh/);
  await assert.rejects(opsEnvs(cliOf(e).cli, ['set', 'dev', 'NOEQUALS']), /want <env> NAME=VALUE/);
  for (const args of [['list', '--project'], ['--project=', 'list'], ['show', 'dev', '-project', '']]) {
    await assert.rejects(opsEnvs(cliOf(e).cli, args), { message: 'ops envs: --project needs a value' }, args.join(' '));
  }
  await assert.rejects(opsEnvs(cliOf(e).cli, ['list', '--wi', 'p#1']), { message: 'ops envs list: takes no --wi' });
  assert.equal(e.seen.length, 3);
});

test('ops envs deploy: the outcome printed; a run that did not pass exits 1', T, async () => {
  const ok = fakeEngine({ 'POST /ops/envs/deploy': { status: 200, body: record('ok') } });
  const c = cliOf(ok);
  await opsEnvs(c.cli, ['deploy', 'dev', '--wi', 'p#1', '--commit', 'abc']);
  assert.deepEqual(JSON.parse(ok.seen[0]!.body), { env: 'dev', commit: 'abc', wi: 'p#1' });
  assert.match(c.out(), /^env dev \(p\) at cccccccccccc: ok: deploy ok\nlog: \/data\/envs\/logs\/x\.log\n--- output \(tail, redacted\)\ndeploying with \[masked credential\]\n$/);
  const bad = fakeEngine({ 'POST /ops/envs/deploy': { status: 200, body: record('failed') } });
  await assert.rejects(opsEnvs(cliOf(bad).cli, ['deploy', 'dev']), (err) => err instanceof ExitStatus && err.code === 1);
  const missing = fakeEngine({ 'POST /ops/envs/deploy': { status: 409, body: { code: 'DAEMON-409', detail: 'env dev: missing credential DEPLOY_TOKEN (set with pf ops envs credential set dev <NAME>, the value on stdin)' } } });
  await assert.rejects(opsEnvs(cliOf(missing).cli, ['deploy', 'dev']), /DAEMON-409: env dev: missing credential DEPLOY_TOKEN/);
});

test('ops envs deploy: the engine call covers deploy plus health with a margin; the other actions keep the default timeout', T, async () => {
  const row = { name: 'dev', repo: 'app', kind: 'personal', problems: [], warnings: [], vars: [], credentials: [], last: null };
  const e = fakeEngine({
    'POST /ops/envs/deploy': { status: 200, body: record('ok') },
    'POST /ops/envs/set': { status: 200, body: { detail: 'variable OUT_DIR of p/dev set on this host' } },
    'GET /ops/envs': { status: 200, body: { project: 'p', envs: [row] } },
    'GET /ops/envs/show': { status: 200, body: { project: 'p', env: row } },
  });
  const deploy = cliOf(e);
  await opsEnvs(deploy.cli, ['deploy', 'dev']);
  assert.deepEqual(deploy.timeouts, [2895 * 60_000]);
  for (const args of [['--project', 'p'], ['show', 'dev'], ['set', 'dev', 'OUT_DIR=/srv']]) {
    const c = cliOf(e);
    await opsEnvs(c.cli, args);
    assert.deepEqual(c.timeouts, [undefined], args.join(' '));
  }
});
