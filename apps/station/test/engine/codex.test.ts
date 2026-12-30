// carries: apps/station/src/production.ts apps/station/src/station.ts packages/execution/src/station/connect.ts packages/execution/src/station/ticket-butler-session.ts packages/workflow/src/engine/butler-session.ts packages/session/src/adapters/codex.ts packages/session/src/task/codex.ts packages/session/src/task/dispatch.ts packages/session/src/service/turns.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import type { Connection } from '@polyforge/execution';
import { readConfig } from '@polyforge/settings/host';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { parseEngineArgs } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';
import { setEnv } from '../session/claude-station.ts';

const T = { timeout: 90_000 };
const wi = 'wi_t', hub = 'default', project = 'p', model = 'codex:gpt-b:high';
const fake = fileURLToPath(new URL('../../../../packages/session/src/adapters/fixtures/codex.mjs', import.meta.url));

async function host(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'station-codex-')));
  later(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, 'home'), bin = join(home, '.local', 'bin'), workspace = join(root, 'work'), lanes = join(root, 'lanes');
  for (const dir of [bin, workspace, join(lanes, '_butler')]) mkdirSync(dir, { recursive: true });
  for (const name of ['common', 'ticket']) writeFileSync(join(lanes, '_butler', `${name}.md`), '手册');
  const script = join(root, 'codex.mjs');
  writeFileSync(script, readFileSync(fake));
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\n[ "$1" = --version ] && exec echo 'codex-cli 0.180.0'\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o700 });
  setEnv(t, { HOME: home, PF_STATION_CODEX: join(bin, 'codex') });
  const aihub = await recordingHub(t, ({ uri }) => ({ status: 200, body: JSON.stringify(uri.includes('/work-items/wi_') ? { id: wi, project, status: 'running' }
    : uri.includes('/work-items') || uri.includes('/ready-queue') ? { view: 'items', items: [], total: 0, next_cursor: '' }
      : uri.endsWith('/projects/p') ? { id: project, name: project, status: 'active', settings: {}, settings_rev: 1 } : {}) }));
  const config = join(root, 'config.toml');
  writeFileSync(config, `[host]\ndefault_models = ["${model}"]\n[hub.${hub}]\nserver = "${aihub.url}"\napi_key = "fixture"\n`
    + `[workspace."${workspace}"]\nname = "ws"\nproject.${project}.hub = "${hub}"\n`, { mode: 0o600 });
  writeProjectSettings(config, hub, project, { butler: { ticket: { models: ['codex:gone', model] } } });
  const launch = parseEngineArgs(['--config', config, '--server', aihub.url, '--api-key', 'fixture', '--socket', join(root, 's.sock'), '--machine-id', 'm',
    '--data-dir', join(root, 'data'), '--workflows-dir', lanes, '--heartbeat-every', '0', '--git-remote-base', join(root, 'remote')]);
  const state = join(root, 'state');
  const settings = readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace });
  const station = production(settings, launch, { home, cwd: workspace, env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, log() {} });
  later(t, () => station.close());
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  settings.origin.port = String((station.server.address() as { port: number }).port);
  const { origin } = settings.origin;
  let cookie = '';
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(origin + path, { method: body ? 'POST' : 'GET', ...(body !== undefined && { body: JSON.stringify(body) }),
      headers: { origin, cookie, ...(body !== undefined && { 'content-type': 'application/json' }) } });
    assert.equal(response.status, 200, `${path}: ${response.status} ${await response.clone().text()}`);
    cookie ||= response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return await response.json() as any;
  };
  await api('/api/web-auth', { password: 'fixture password' });
  await station.start();
  const connection = station.services.hub(hub) as Connection;
  const log = () => readFileSync(join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  const turns = () => log().filter(({ method }) => method === 'turn/start').map(({ params }) => params);
  const replies = (id: string) => station.services.sessions.history({ kind: 'user' }, { id, tail: 30 }).rows
    .flatMap(row => row.kind === 'message' && row.message.role === 'assistant' ? [row.message.text] : []);
  return { root, state, workspace, api, connection, log, turns, replies };
}

test('a whole host with only Codex on it: a session, the ticket\'s butler, a step and a task each run on it', T, async t => {
  const h = await host(t);
  const { api, connection: c } = h;
  const { sessionId } = await api('/api/agent/new', { type: 'ensure_session', harness: 'codex', cwd: h.workspace });
  await api(`/api/agent/${sessionId}`, { type: 'prompt', message: '你好' });
  await eventually(() => assert.deepEqual(h.replies(sessionId), ['收到：你好']));
  assert.equal(h.log().find(({ argv }) => argv)!.env.CODEX_HOME, null, 'a session runs on ~/.codex');

  const lane = join(c.root, wi, 'lane');
  mkdirSync(lane, { recursive: true });
  for (const name of ['LANE', 'build']) writeFileSync(join(lane, `${name}.md`), name);
  mkdirSync(join(c.root, '.claims'), { recursive: true });
  writeFileSync(join(c.root, '.claims', wi), JSON.stringify({ session: 'claim', project }));
  await c.guard.open(wi, { project, slug: 'p#1', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never,
    { step: { build: { models: [model] } } } as never);
  const butler = () => c.projects.rowFor(project, wi)!.view();
  await eventually(() => assert.equal(h.replies(butler().sessionId!).length, 1));
  assert.deepEqual([butler().harness, butler().model], ['codex', 'gpt-b'], 'the model Codex does not list is passed over');

  await c.tools.call({ kind: 'user' }, '/agent/start', { wi, role: 'step', step: 'build' });
  const step = c.guard.get(wi).session ?? c.guard.members(wi).agents.build!;
  await eventually(() => assert.equal(h.replies(step).length, 1));
  const inStep = h.log().find(({ env }) => env?.PF_STEP_TOKEN)!;
  assert.equal(inStep.env.CODEX_HOME, join(h.state, 'codex-step'));

  const { id } = await c.tasks.spawn({ project, prompt: 'look around' });
  await eventually(async () => assert.notEqual((await c.tasks.show(id)).state, 'running'));
  const task = await c.tasks.show(id);
  assert.deepEqual([task.state, task.error ?? ''], ['completed', '']);
  assert.deepEqual(h.log().filter(({ method }) => method === 'thread/start').map(({ params }) => params.ephemeral === true), [false, false, false, true]);
  assert.deepEqual(h.turns().slice(1).map(({ model, effort }) => [model, effort]), [['gpt-b', 'high'], ['gpt-b', 'high'], [undefined, 'high']]);
});
