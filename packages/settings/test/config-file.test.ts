import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withWriteLock } from '@polyforge/kernel';
import { later, stop } from '../../../test/fixtures/teardown.ts';
import { configFile, ConfigConflict, withEnv, type HostConfig } from '../src/index.ts';

function fixture(t: TestContext, source?: string) {
  const root = mkdtempSync(join(tmpdir(), 'settings-'));
  later(t, () => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'config.toml');
  if (source) writeFileSync(path, source);
  return { file: configFile(path), path, text: () => readFileSync(path, 'utf8') };
}

test('processes wait for the file lock, reread under it and keep both unrelated edits', async t => {
  const { file, path } = fixture(t);
  const writers = ['jobs', 'tasks', 'hub'].map(mode => {
    const child = fork(new URL('./config-writer.ts', import.meta.url), [path, mode]);
    later(t, () => stop(child));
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
  socket: '~/demo.sock', max_jobs: 5, max_tasks: 1, heavy_slots: 2,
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
`;
const legacy = `models = [
  "pi:demo", # first
  "claude:demo",
]
task = { models = ["pi:task"] }
step.build = { params = { pi_subagents = 'off' } }
memory_policy = { record = ["a,b"], skip = [] }
butler = { auto_start = true, file = [{ lane = 'ship', goal = 'demo', count = ['pf','run'], min = 2, every_minutes = 30 }] }
`;

test('one named section includes every descendant and leaves unrelated source intact', async t => {
  const { file, text, path } = fixture(t, hubText + mapping);
  const original = file.read(ws);
  const project = original.value!.project!['lib.ts'];
  assert.deepEqual(project, { hub: 'demo' });
  const changed = (await file.update(ws, { disabled: true }, original));
  assert.deepEqual(changed.value?.project, original.value?.project);
  assert.ok(text().startsWith(hubText));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, text().replace('name = "example"', 'name = "changed"'));
  await assert.rejects(file.update(ws, { name: 'other' }, changed), ConfigConflict);
  const before = text();
  await file.update('host', { max_jobs: 4 }, file.read('host'));
  assert.ok(text().startsWith(before));
  assert.doesNotMatch(JSON.stringify(file.read()), /dummy#token|api_key/);
});

test('a rejected table names the header and its location without quoting its settings', t => {
  const { file, path } = fixture(t, hubText + '[model]\nsource = "private-value"\n');
  assert.throws(() => file.read(), (error: Error) => {
    assert.match(error.message, /\[model\] at line 5/);
    assert.ok(error.message.includes(path));
    assert.doesNotMatch(error.message, /private-value|dummy#token/);
    return true;
  });
});

test('a config that still names a dropped setting loads, and the next host edit removes it', async t => {
  const { file, path, text } = fixture(t, '[host]\nmax_jobs = 3\nheavy_load_threshold = 18\n' + hubText);
  const { value, cas } = file.read('host');
  assert.deepEqual(value, { max_jobs: 3 });
  assert.deepEqual(configFile(path).read().host, { max_jobs: 3 });
  await file.update('host', { max_tasks: 4 }, { cas });
  assert.equal(text(), '[host]\nmax_jobs = 3\nmax_tasks = 4\n' + hubText);
});

test('invalid TOML or schema never rewrites the file or echoes a credential', async t => {
  const { file, path, text } = fixture(t);
  for (const source of [
    '[host]\nmax_jobs=3\nmax_jobs=4', '[host]\n[host]', '[host]\nstep_timeout = "0s"',
    '[host]\ncommand_path = ["relative"]', '[host]\npython = "x"',
    '[host]\nmodel_error_patterns = [""]', '[host]\nmax_jobs = 0.5', '[host]\ncontainer_engine = "local"',
    '[host]\ndefault_models=["other:x"]', '[host]\nstall_window="0m"', '[hub.bad]\napi_key = "dummy#token',
    '[other]\nx=true', 'server="https://hub.invalid"', '[workspace."relative"]\nname="bad"',
    hubText + mapping.replace('hub = "demo"', 'hub = "absent"'), hubText + mapping + legacy,
    hubText + mapping.replace('hub = "demo"', 'hub = 1'),
  ]) {
    writeFileSync(path, source);
    assert.throws(() => file.read(), (e: Error) => !e.message.includes('dummy#token'));
    await assert.rejects(file.update('host', { max_jobs: 2 }, { cas: '' }));
    assert.equal(text(), source);
  }
});

test('a killed writer leaves exactly the old or the new file and a retry can take the lock', async t => {
  for (const point of ['config.before-rename', 'config.after-rename']) {
    const before = '[host]\nmax_jobs = 1\n';
    const { file, path, text } = fixture(t, before);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { configFile } from '@polyforge/settings';
      const file = configFile(process.argv[1]);
      await file.update('host', { max_jobs: 2 }, file.read('host'));
    `, path], { env: { ...process.env, PF_CRASH_AT: point } });
    assert.equal(result.signal, 'SIGKILL', result.stderr.toString());
    assert.equal(text(), point === 'config.before-rename' ? before : '[host]\nmax_jobs = 2\n');
    await file.update('host', { max_tasks: 3 }, file.read('host'));
    assert.equal(file.read().host.max_tasks, 3);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test('home-relative workspace headers and absolute section ids address the same revision', async t => {
  const { file, path, text } = fixture(t, hubText + mapping.replaceAll('/demo.with dots', '~/demo'));
  await withEnv({ HOME: '/home/test' }, async () => {
    const abs = { workspace: '/home/test/demo' };
    const relative = { workspace: '~/demo' };
    const first = file.read(abs);
    assert.equal(first.value?.name, 'example');
    assert.deepEqual(file.read(relative), first);
    assert.deepEqual(Object.keys(file.runtime().workspace), [abs.workspace]);
    const next = await file.update(relative, { disabled: true }, first);
    assert.deepEqual(next, file.read(abs));
    assert.equal(next.value?.disabled, true);
    await assert.rejects(file.update(abs, { name: 'stale' }, first), ConfigConflict);
    writeFileSync(path, text() + `[workspace."${abs.workspace}"]\nname = "duplicate"`);
    assert.throws(() => file.read(), /demo/);
  });
});

test('bad mappings name the file and offending project or path without exposing values', t => {
  const { file, path } = fixture(t);
  const ws = (path: string) => `[workspace."${path}"]\nname="test"\n[workspace."${path}".project.demo]\nhub="demo"\n`;
  const cases: [string, string[]][] = [
    ['project = "dummy#token"', ['unknown key "project"']],
    [hubText + ws('relative'), ['relative']], [hubText + ws('/trailing/'), ['trailing']],
    [hubText + ws('/one') + ws('/two'), ['/one', '/two', 'demo']],
    [hubText + ws('/one') + '[workspace."/one".project.demo]\n', ['/one', 'demo']],
  ];
  for (const [body, tokens] of cases) {
    writeFileSync(path, body);
    for (const read of [file.read, file.runtime]) assert.throws(() => read(), (error: Error) => {
      assert.doesNotMatch(error.message, /dummy#token/);
      for (const token of [path, ...tokens]) assert.ok(error.message.includes(token), error.message);
      return true;
    });
  }
});

test('legacy project diagnostics locate the exact key after multiline arrays without quoting input values', t => {
  const { file, path } = fixture(t);
  const start = hubText + mapping;
  const bad = `models = [\n  "private",\n]\n`;
  writeFileSync(path, (start + bad).replaceAll('\n', '\r\n'));
  assert.throws(() => file.read(), (error: Error) => {
    assert.match(error.message, /lib\.ts\.models/);
    assert.ok(error.message.includes('项目设置已迁到「设置 › AIHub › 项目」，存在 projects/<AIHub>/<项目>.json'), error.message);
    assert.equal(error.message.match(/line (\d+)/)?.[1], String(start.split('\n').length));
    assert.ok(error.message.includes(path));
    assert.doesNotMatch(error.message, /private|dummy#token/);
    return true;
  });
});

test('validation identifies the failing list element or scalar without disclosing its value', t => {
  const { file, path } = fixture(t);
  writeFileSync(path, '[host]\ndefault_models = [\n "pi:demo",\n "private"\n]');
  assert.throws(() => file.read(), (error: Error) => {
    assert.match(error.message, /host\.default_models\[1\]/);
    assert.match(error.message, /line 4\b/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  writeFileSync(path, '[hub.demo]\nserver = "https://demo.invalid"\napi_key = 123456');
  assert.throws(() => file.runtime(), (error: Error) => {
    assert.match(error.message, /hub\.demo\.api_key/);
    assert.match(error.message, /line 3\b/);
    assert.doesNotMatch(error.message, /123456/);
    return true;
  });
});

test('a legacy project key is refused by reads and routing without rewriting the file', async t => {
  const bad = mapping + 'models = ["pi:b"]\n';
  const { file, text } = fixture(t, hubText + bad);
  for (const read of [file.read, file.runtime, file.routing]) {
    assert.throws(() => read(), /lib\.ts\.models.*设置 › AIHub › 项目/);
  }
  assert.equal(text(), hubText + bad);
  const good = fixture(t, hubText + mapping);
  const snapshot = good.file.read(ws);
  const before = good.text();
  await assert.rejects(good.file.update(ws, { project: { demo: { hub: 'demo', models: ['pi:a'] } } as never }, snapshot), /设置 › AIHub › 项目/);
  assert.equal(good.text(), before);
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
