// carries: apps/station/src/src.ts packages/execution/src/engine-state.ts apps/station/src/assemble.ts
// Recoverability in the TS station: a configuration the engine refuses (a workspace
// mapped to a directory that is gone) leaves the pages up; Settings reads the AIHub list from the files and says why
// the engine does not run, in words that name no 「Cell」; unbinding the workspace there writes the file; the engine
// starts again a second after that write.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { engineDownText, engineRetryMs } from '@polyforge/execution';
import { stationProcess } from './station-process.ts';

const T = { timeout: 120_000 };
// Words no page may use (owner rule): the four, and pf's English one.
const banned = /工作站|客户端|宿主机|Cell/;

test('the engine retries after 30 s, doubling to 5 min; the page sentence names no Cell', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(engineRetryMs), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
  const said = engineDownText('default Cell (/h/config.toml): workspace /w/demo: stat /w/demo: no such file or directory (config /h/config.toml)');
  assert.equal(said, '执行引擎未运行：default AIHub (/h/config.toml): workspace /w/demo: stat /w/demo: no such file or directory (config /h/config.toml)。修正配置后会自动恢复。');
  assert.doesNotMatch(said, banned);
  assert.equal(engineDownText('starting'), '执行引擎正在启动，请稍后再试。');
});

test('an engine refused by a gone workspace: pages up, Settings says why and unbinds it, the engine starts a second later', T, async t => {
  // The registered workspace demo, mapped in the default AIHub, its folder deleted by hand.
  const { child, exited, said, config, workspace, until, socketGet, signIn } = await stationProcess(t,
    root => `[hub.default]\nserver = "http://127.0.0.1:9"\napi_key = "k-f2"\nuser_id = "usr_owner"\n\n[workspace."${join(root, 'demo')}"]\nname = "demo"\n[workspace."${join(root, 'demo')}".project.demo]\nhub = "default"\n`,
    ['--machine-id', 'm-f2']);
  const gone = join(workspace, 'demo');

  // The engine refuses; the pages serve.
  await until(() => said().includes('refusing to start') && said().includes('Workstation listening') || undefined);
  await assert.rejects(socketGet('/status'), 'no engine socket while it is refused');
  const page = await signIn();
  const get = async (path: string) => (await page(path)).body;

  // Settings: why, from the files: the AIHub list (default degraded, its execution closed by the engine), one sentence.
  const settings = await get('/api/settings');
  assert.match(settings.issues?.engine ?? '', /^执行引擎未运行：.*demo.*修正配置后会自动恢复。$/, JSON.stringify(settings.issues));
  assert.doesNotMatch(settings.issues.engine, banned);
  assert.deepEqual(settings.cells?.map((cell: Record<string, unknown>) => [cell.id, cell.state, cell.executionDisabledReason]), [['default', 'degraded', 'engine-down']],
    JSON.stringify(settings.failures ?? settings.cells));
  // A page call the engine must answer says the same sentence.
  const projects = await get('/api/workspaces/projects?profile=default');
  assert.doesNotMatch(JSON.stringify(projects), banned);

  // The workspace and its mapping read from the files; unbinding it (projects cleared) writes the file.
  const index = await get('/api/workspaces');
  const demo = index.workspaces?.find((row: Record<string, unknown>) => row.path === gone);
  assert.deepEqual(demo?.bindings, [{ profile: 'default', projects: ['demo'] }], JSON.stringify(index));
  const hash = index.cells?.find((cell: Record<string, unknown>) => cell.profile === 'default')?.configHash;
  assert.match(hash ?? '', /^[0-9a-f]{64}$/, JSON.stringify(index.cells));
  const bind = await page('/api/workspaces/binding', { path: gone, profile: 'default', projects: [], expectHash: hash });
  assert.equal(bind.status, 200, bind.text);
  assert.doesNotMatch(await readFile(config, 'utf8'), /project\.demo|hub = /);

  // The engine starts again right after that write: its socket answers, Settings has nothing to say.
  const status = await until(() => socketGet('/status').catch(() => undefined), 20_000);
  assert.equal(status.status, 200, status.body);
  const after = await get('/api/settings');
  assert.equal(after.issues?.engine, undefined);
  assert.equal(after.cells?.[0]?.state, 'serving', JSON.stringify(after.cells));

  child.kill('SIGTERM');
  assert.equal(await exited, 0, said());
});
