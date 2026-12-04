// G4 (TS-SPLIT §4, plan-test G6): the task-reports document across implementations. The frozen Go task package
// (conformance/go/e8xval, built here with GOWORK=off) writes dev.28 records the TS store reads; the TS store writes
// records the Go store reads back to the same values and prunes the same way; and a TS record re-written by TS is
// byte-identical to what Go writes for the same value (the read-only keys of E-4 aside).
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marshal } from '@polyforge/pf-core/contract';
import { Store, Task } from '../../src/task/index.ts';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const opts = { timeout: 300_000 };
let tool = '';
let toolDir = '';

before(() => {
  toolDir = mkdtempSync(join(tmpdir(), 'E8-xval-'));
  tool = join(toolDir, 'e8xval');
  const r = spawnSync('go', ['build', '-o', tool, './conformance/go/e8xval'], {
    cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8', timeout: 280_000,
  });
  assert.equal(r.status, 0, `go build e8xval: ${r.stderr}`);
});

after(() => rmSync(toolDir, { recursive: true, force: true }));

function go(...args: string[]): string {
  const r = spawnSync(tool, args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `e8xval ${args[0]}: ${r.stderr}`);
  return r.stdout;
}

test('Go writes, TS reads: every dev.28 record decodes, the E-4 keys are dropped, the rest is the value Go wrote', opts, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'E8-g4-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const goRecs = JSON.parse(go('write', data)) as Record<string, unknown>[];
  const ts = await new Store(data).list();
  assert.equal(goRecs.length, 3);
  // the same order Go's List answers (created_at, then id — the instants, not the zone-bearing text)
  assert.deepEqual(ts.map((x) => x.id), (JSON.parse(go('read', data)) as { id: string }[]).map((x) => x.id));
  assert.deepEqual(ts.map((x) => x.id), ['task_00000000000000a3', 'task_00000000000000a1', 'task_00000000000000a2']);
  for (const tsRec of ts) {
    // TS re-encodes the value it read: Go's own file bytes, minus the dropped keys (times keep their zone and ns)
    const goBytes = (await readFile(join(data, 'task-reports', tsRec.id + '.json'), 'utf8')).replace(',"read_only_tools":true,"synchronous":true', '');
    assert.equal(marshal(Task, tsRec), goBytes, tsRec.id);
  }
  const old = ts.find((x) => x.id === 'task_00000000000000a3')!;
  assert.ok(!('read_only_tools' in old.spec) && !('synchronous' in old.spec));
});

test('TS writes, Go reads: the Go store lists the same values; Go prunes a TS store the TS way', opts, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'E8-g4-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const s = new Store(data);
  const now = Date.now();
  const recs: Task[] = [
    {
      id: 'task_00000000000000d1', spec: { project: 'p', prompt: 'x<y>&"z" ', candidates: ['claude:opus'], max_duration_ns: 2.4e12, max_tokens: 1e6, analysis_of: 'wi_1', analysis_retries: 2 },
      state: 'interrupted', created_at: new Date(now - 1000).toISOString(), started_at: new Date(now - 1000).toISOString(),
      ended_at: new Date(now).toISOString(), candidate: 'claude:opus', wall_consumed_ns: 1_000_000_123, tokens_consumed: 77,
      report: '报告', truncated: true, error: 'the daemon stopped while the task ran',
      attempts: [{ candidate: 'pi:a/b', cause: 'tool_hung', evidence: 'e' }],
    },
    { id: 'task_00000000000000d2', spec: { project: 'p', max_duration_ns: 1, max_tokens: 1 }, state: 'running', created_at: new Date(now).toISOString(), wall_consumed_ns: 0, tokens_consumed: 0 },
    { id: 'task_00000000000000d3', spec: { project: 'p', max_duration_ns: 1, max_tokens: 1 }, state: 'completed', created_at: new Date(now - 9 * 86_400_000).toISOString(), wall_consumed_ns: 0, tokens_consumed: 0 },
  ];
  for (const r of recs) await s.save(r);
  const goRead = JSON.parse(go('read', data)) as unknown[];
  const tsRead = await s.list();
  // Go's view, re-marshaled by Go, equals the TS bytes of the TS view
  assert.equal(JSON.stringify(goRead.map((g) => JSON.parse(marshal(Task, g as Task)))), JSON.stringify(tsRead.map((x) => JSON.parse(marshal(Task, x)))));
  for (const r of recs) {
    assert.equal((await readFile(join(s.dir(), r.id + '.json'), 'utf8')), marshal(Task, r));
  }
  assert.equal(go('prune', data, new Date(now).toISOString()).trim(), '1');
  assert.deepEqual((await readdir(s.dir())).sort(), ['task_00000000000000d1.json', 'task_00000000000000d2.json']);
});

test('w72 analysis task on a fake claude: the TS task-reports record has the shape the Go manager writes', opts, async (t) => {
  const { chmod, writeFile } = await import('node:fs/promises');
  const { Manager, ExecRunner } = await import('../../src/task/index.ts');
  const { TokenRegistry } = await import('../../src/token/index.ts');
  const root = await mkdtemp(join(tmpdir(), 'E8-w72-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'claude');
  // a fake Claude Code in stream-json: init, one assistant reply with usage, the result
  await writeFile(bin, `#!/bin/sh
cat >/dev/null
# a heredoc, not echo: dash's echo would turn the JSON's \\n escapes into line breaks
cat <<'JSON'
{"type":"system","subtype":"init","model":"m","tools":["Read"]}
{"type":"assistant","message":{"id":"msg_1","model":"m","role":"assistant","content":[{"type":"text","text":"## 分析\\n1. 结论"}],"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":0}}}
{"type":"result","subtype":"success","is_error":false,"result":"## 分析\\n1. 结论","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":0}}
JSON
`);
  await chmod(bin, 0o755);
  const { mkdir } = await import('node:fs/promises');
  for (const d of ['go-data', 'go-ws', 'ts-data', 'ts-ws']) await mkdir(join(root, d));
  const goRec = JSON.parse(go('run', join(root, 'go-data'), join(root, 'go-ws'), bin, 'wi_x')) as Record<string, unknown>;

  const m = new Manager({
    store: new Store(join(root, 'ts-data')),
    runner: new ExecRunner({
      piBin: '', claudeBin: () => bin, claudeConfigDir: join(root, 'ts-ws', '.no-claude-config'), piAgentDir: '',
      daemonID: 'd-xval', socketPath: '', cell: 'default', tokens: new TokenRegistry(),
      baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root }),
    }),
    resolve: async () => ['claude:m'],
    workDir: async () => join(root, 'ts-ws'),
  });
  t.after(() => m.close());
  const tk = await m.spawn({ project: 'demo', prompt: 'analyse wi_x', analysis_of: 'wi_x' });
  const deadline = Date.now() + 60_000;
  let ts = await m.show(tk.id);
  while (ts.state === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    ts = await m.show(tk.id);
  }
  const tsRec = JSON.parse(await readFile(join(root, 'ts-data', 'task-reports', tk.id + '.json'), 'utf8')) as Record<string, unknown>;
  // the same keys, in the same order, at every level; the same values where they are not a fresh id, time or duration
  const shape = (v: unknown): unknown => v !== null && typeof v === 'object' && !Array.isArray(v)
    ? Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shape(x)])
    : Array.isArray(v) ? v.map(shape) : typeof v;
  assert.deepEqual(shape(tsRec), shape(goRec));
  const facts = (r: Record<string, unknown>) => {
    const { id, created_at, started_at, ended_at, wall_consumed_ns, ...rest } = r;
    void id, created_at, started_at, ended_at, wall_consumed_ns;
    return rest;
  };
  assert.deepEqual(facts(tsRec), facts(goRec));
  assert.equal(tsRec.state, 'completed');
  assert.equal(tsRec.report, '## 分析\n1. 结论');
});
