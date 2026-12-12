import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withWriteLock } from '@polyforge/kernel';
import { configFile, ConfigConflict, type HostConfig } from '../src/index.ts';

function fixture(t: TestContext, source?: string) {
  const root = mkdtempSync(join(tmpdir(), 'settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'config.toml');
  if (source) writeFileSync(path, source);
  return { file: configFile(path), path, text: () => readFileSync(path, 'utf8') };
}

test('processes wait for the file lock, reread under it and keep both unrelated edits', async t => {
  const { file, path } = fixture(t);
  const writers = ['jobs', 'tasks', 'hub'].map(mode => {
    const child = fork(new URL('./config-writer.ts', import.meta.url), [path, mode]);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { child, ready: once(child, 'message'), exit: once(child, 'exit') };
  });
  await withWriteLock(path, async () => {
    await Promise.all(writers.map(w => w.ready));
    await Promise.all(writers.map(({ child }) => {
      const attempted = once(child, 'message');
      child.send('start');
      return attempted;
    }));
    assert.equal(existsSync(path), false);
  });
  const codes = await Promise.all(writers.map(async w => (await w.exit)[0]));
  assert.deepEqual(codes.slice(0, 2).sort(), [0, 2]);
  assert.equal(codes[2], 0);
  assert.equal(file.read().hub.demo.user_id, 'sample');
  assert.equal(Object.keys(file.read().host).length, 1);
});

const host: HostConfig = {
  socket: '~/demo.sock', max_jobs: 5, max_tasks: 1, heavy_slots: 2, heavy_load_threshold: 0.75,
  default_models: ['pi:example/model', 'claude:demo'], step_timeout: '1h30m', stall_window: '-1s',
  command_path: ['/tools', '/tools/bin'], claude_bin: 'assistant', agent_language: 'zh',
  harness_root: '~/demo', operator_agent_dir: '/agents', transient_error_patterns: ['# lost', 'a"b', '\\d+'],
  model_error_patterns: [], slow_model_median: '2s', slow_model_p90: '1m', container_engine: 'podman',
};

test('empty reads create nothing and host edits round trip with owner-only mode', async t => {
  const { file, path } = fixture(t);
  const empty = file.read('host');
  assert.deepEqual(empty.value, {});
  assert.equal(existsSync(path), false);
  const saved = await file.update('host', host, { cas: empty.cas });
  assert.deepEqual(configFile(path).read('host'), saved);
  assert.deepEqual(saved.value, host);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await file.update('host', { heavy_slots: null }, saved);
  assert.equal(file.read().host.heavy_slots, undefined);
  assert.equal(file.read().host.step_timeout, host.step_timeout);
});

const hubText = `[hub.demo]
server = 'https://hub.invalid'
api_key = "dummy#token"
user_id = "sample"
`;
const ws = { workspace: '/demo.with dots' };
const mapping = `[workspace."/demo.with dots"]
name = "example"
[workspace."/demo.with dots".project."lib.ts"]
hub = "demo"
models = [
  "pi:demo", # first
  "claude:demo",
]
task = { models = ["pi:task"] }
step.build = { params = { pi_subagents = 'off' } }
step.merge = { by = "human" }
step.verify.skip = true
memory_policy = { record = ["a,b"], skip = [] }
butler = { auto_start = true, file = [{ lane = 'ship', goal = 'demo', count = ['pf','run'], min = 2, every_minutes = 30 }] }
`;

test('one named section includes every descendant and leaves unrelated source intact', async t => {
  const { file, text, path } = fixture(t, hubText + mapping);
  const original = file.read(ws);
  const project = original.value!.project!['lib.ts'];
  assert.deepEqual(project.models, ['pi:demo', 'claude:demo']);
  assert.deepEqual(project.step?.build.params, { pi_subagents: 'off' });
  assert.equal(project.butler?.file?.[0].min, 2);
  const changed = (await file.update(ws, { disabled: true }, original));
  assert.deepEqual(changed.value?.project, original.value?.project);
  assert.ok(text().startsWith(hubText));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, text().replace('pi:task', 'pi:other'));
  await assert.rejects(file.update(ws, { name: 'other' }, changed), ConfigConflict);
  const before = text();
  await file.update('host', { max_jobs: 4 }, file.read('host'));
  assert.ok(text().startsWith(before));
  assert.doesNotMatch(JSON.stringify(file.read()), /dummy#token|api_key/);
});

test('invalid TOML or schema never rewrites the file or echoes a credential', async t => {
  const { file, path, text } = fixture(t);
  for (const source of [
    '[host]\nmax_jobs=3\nmax_jobs=4', '[host]\n[host]', '[host]\nstep_timeout = "0s"',
    '[host]\ncommand_path = ["relative"]', '[host]\nheavy_load_threshold = -1', '[host]\npython = "x"',
    '[host]\nmodel_error_patterns = [""]', '[host]\nmax_jobs = 0.5', '[host]\ncontainer_engine = "local"',
    '[host]\ndefault_models=["other:x"]', '[host]\nstall_window="0m"', '[hub.bad]\napi_key = "dummy#token',
    '[other]\nx=true', 'server="https://hub.invalid"', '[workspace."relative"]\nname="bad"',
    hubText + mapping.replace('skip = true', 'skip = 1'), hubText + mapping.replace('human', 'other'),
    hubText + mapping.replace('min = 2', 'min = 0'), hubText + mapping.replace('"demo"', '"absent"'),
    hubText + mapping.replace('by = "human"', 'by = "human", skip = true'),
    hubText + mapping.replace('pi_subagents', '2_invalid'), hubText + mapping.replace("'off'", '"a\\nb"'),
    hubText + mapping.replace('"claude:demo"', '"pi:demo"'),
    hubText + mapping.replace('skip = true', 'skip = true\n[workspace."/demo.with dots".project."lib.ts".step.verify]'),
  ]) {
    writeFileSync(path, source);
    assert.throws(() => file.read(), (e: Error) => !e.message.includes('dummy#token'));
    await assert.rejects(file.update('host', { max_jobs: 2 }, { cas: '' }));
    assert.equal(text(), source);
  }
});

test('a list explicitly set empty is distinct from an inherited project model list', async t => {
  const { file } = fixture(t, hubText + mapping.replace('"pi:task"', ''));
  assert.deepEqual(file.read(ws).value?.project?.['lib.ts'].task?.models, []);
});

test('a concurrent field edit conflicts even on another field of the same section', async t => {
  const { file, text } = fixture(t, '[host]\nmax_jobs = 1\n');
  const snapshot = file.read('host');
  const writes = [{ max_jobs: 2 }, { max_tasks: 3 }].map(patch => file.update('host', patch, snapshot));
  const results = await Promise.allSettled(writes);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(results.some(r => r.status === 'rejected' && r.reason instanceof ConfigConflict));
  const before = text();
  await assert.rejects(file.update('host', { max_tasks: 0 }, file.read('host')));
  assert.equal(text(), before);
});
