// carries: apps/station/src/faces/execution.ts, apps/station/src/faces/scenario.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createBus } from '@polyforge/events';
import { Guard, Slots, freezeHeader, type LaneSnapshot } from '@polyforge/workflow/host';
import { executionPages } from '../../src/faces/execution.ts';
import { scenario } from '../../src/faces/scenario.ts';
import { signedIn } from './accounts-page.ts';

const caller = (route: ReturnType<typeof signedIn>) => async (method: string, path: string) => {
  const req = Object.assign(Readable.from([]), { method, url: path, headers: { origin: 'https://host.test' } });
  const answer: { status: number; body: any } = { status: 0, body: {} };
  const res = {
    writeHead(status: number) { answer.status = status; return res; },
    setHeader() {},
    end(text: string) { answer.body = JSON.parse(text); },
  };
  assert.ok(await route(req as never, res as never, new URL(path, 'https://host.test'), { token: 't', verify() {}, origin: new URL('https://host.test') }));
  return answer;
};

test('GET /api/polyforge/runs/{wi}/script serves script progress and record log tails in both production and scenario assemblies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'script-face-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wi_1');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'artifacts', 'runs'), { recursive: true });
  const bus = createBus();
  const guard = new Guard(
    { root, hub: 'default', bus, slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60_000, stop: async () => {}, pendingwrites: { async enqueue() {} } },
    { dir: () => dir, copy: () => undefined, apart: () => undefined, unreachable: () => false, landing: () => ({ queues: () => false, async leave() {}, async recover() {} }) },
  );
  const header = freezeHeader({
    lane: 'check',
    steps: [
      { id: 'write', run: 'session', brief: 'write.md' },
      { id: 'verify', run: 'scripts/verify.ts', budget: '5m' },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  await guard.open('wi_1', { project: 'alpha', header } as unknown as LaneSnapshot, {});
  await guard.apply('wi_1', { kind: 'tool.started', tool: 'script', step: 'verify' });

  writeFileSync(join(dir, 'artifacts', 'runs', '1.log'), 'boot\nrunning check 1\n');
  writeFileSync(join(dir, 'artifacts', 'runs', '2.log'), 'cmd-1 stdout\n');
  writeFileSync(join(dir, 'artifacts', 'runs', '3.log'), 'cmd-2 failed\n');
  writeFileSync(join(dir, 'scripts', 'verify@1.json'), JSON.stringify({
    id: '1', log: 'artifacts/runs/1.log', started: '2027-01-01T00:00:00Z',
    scripts: join(dir, 'lane', 'scripts'), script: join(dir, 'lane', 'scripts', 'verify.ts'),
    result: join(dir, 'scripts', 'verify@1.result.json'), input: { params: {}, dir, workspace: root },
  }));
  const records = [
    {
      id: '2', step: 'verify', round: 1, label: 'suite', unit: 'one', argv: ['npm', 'test'], cwd: dir,
      exit: 0, passed: true, started: '2027-01-01T00:00:01Z', ended: '2027-01-01T00:00:04Z', log: 'artifacts/runs/2.log', sha256: 'a',
    },
    {
      id: '3', step: 'verify', round: 1, label: 'suite', unit: 'two', argv: ['npm', 'run', 'lint'], cwd: dir,
      exit: 1, passed: false, started: '2027-01-01T00:00:04Z', ended: '2027-01-01T00:00:06Z', log: 'artifacts/runs/3.log', sha256: 'b',
    },
  ];
  writeFileSync(join(dir, 'evidence.jsonl'), `${records.map(r => JSON.stringify(r)).join('\n')}\n`);

  const services = {
    hub(name: string) {
      assert.equal(name, 'default');
      return { guard, projects: { rows: new Map([['alpha', {}]]) } };
    },
    hubs: new Map(),
    waitsFor: () => [],
  };
  const call = caller(signedIn(executionPages(services as never, { lanes: {} as never })));

  const live = await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify');
  assert.equal(live.status, 200);
  assert.equal(live.body.running, true);
  assert.equal(live.body.output, 'boot\nrunning check 1');
  assert.equal(live.body.records.length, 2);
  assert.deepEqual(live.body.records.map((r: any) => [r.unit, r.passed, r.durationMs]), [
    ['one', true, 3000],
    ['two', false, 2000],
  ]);

  const recLog = await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify&record=3');
  assert.equal(recLog.status, 200);
  assert.deepEqual(recLog.body, { id: '3', log: 'artifacts/runs/3.log', output: 'cmd-2 failed', truncated: false });

  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha')).status, 400);
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify&round=0')).status, 400);
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify&round=abc')).status, 400);
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=write')).status, 404);
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify&record=99')).status, 404);
  assert.equal((await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=beta&step=verify')).status, 404);

  const unseen = await call('GET', '/api/polyforge/runs/wi_1/script?hub=default&project=alpha&step=verify&round=4');
  assert.equal(unseen.status, 200);
  assert.deepEqual(unseen.body, { step: 'verify', round: 4, running: false, output: '', truncated: false, records: [] });

  const face = scenario({ guard, mailbox: { service: {} as never, scope: { hub: 'default', project: 'alpha' } } });
  const scLive = await face.call({ kind: 'user' }, 'http GET /api/polyforge/runs/{wi}/script', {
    params: { wi: 'wi_1' }, query: new URLSearchParams({ hub: 'default', project: 'alpha', step: 'verify', round: '1' }),
  }) as any;
  assert.equal(scLive.records.length, 2);
  const scLog = await face.call({ kind: 'device' }, 'http GET /api/polyforge/runs/{wi}/script', {
    params: { wi: 'wi_1' }, query: new URLSearchParams({ hub: 'default', project: 'alpha', step: 'verify', round: '1', record: '2' }),
  }) as any;
  assert.equal(scLog.output, 'cmd-1 stdout');
  await assert.rejects(
    face.call({ kind: 'user' }, 'http GET /api/polyforge/runs/{wi}/script', {
      params: { wi: 'wi_1' }, query: new URLSearchParams({ hub: 'default', project: 'beta', step: 'verify', round: '1' }),
    }),
    { code: 'HTTP-404' },
  );
  await assert.rejects(
    face.call({ kind: 'user' }, 'http GET /api/polyforge/runs/{wi}/script', {
      params: { wi: 'wi_1' }, query: new URLSearchParams({ hub: 'other', project: 'alpha', step: 'verify', round: '1' }),
    }),
    { code: 'HTTP-404' },
  );
  await assert.rejects(
    face.call({ kind: 'step', session: 's1' }, 'http GET /api/polyforge/runs/{wi}/script', {
      params: { wi: 'wi_1' }, query: new URLSearchParams({ hub: 'default', project: 'alpha', step: 'verify' }),
    }),
    { code: 'DAEMON-403' },
  );
  await guard.close();
});
