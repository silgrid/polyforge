// carries: apps/workstation/service/pf-direct.ts packages/pf-cli/src/kernel/context.ts
// The station's pf in its own process: every station request it makes goes to the in-process engine, never to a
// socket — even where the pf library hands the work to a copy of the invocation routed to one Cell (forCell), as the
// lane listing does for a directory several Cells map.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { answerJSON, Router } from '@polyforge/pf-station/routes';
import type { RouteRequest } from '@polyforge/pf-station/routes';
import { listenStation } from '@polyforge/pf-station/server';
import { createDirectPf } from '../pf-direct.ts';

const T = { timeout: 60_000 };
const lanes = fileURLToPath(new URL('../../../../workflows', import.meta.url));

let root = '';
let env: Record<string, string> = {};
let close: () => Promise<void> = async () => {};
/** The requests the in-process engine served, and those that reached the station's socket instead. */
const inProcess: string[] = [];
const overSocket: string[] = [];

function station(log: string[]): Router {
  const shared = join(root, 'shared');
  const served = (answer: () => EngineResponse) => async (req: RouteRequest) => {
    log.push(`${req.identity.kind === 'user' ? req.identity.profile : '?'}|${req.method} ${req.path}`);
    return answer();
  };
  const router = new Router({ cells: { resolve: profile => ({ profile }) } });
  router.registerRoute('GET', '/profiles', 'host', served(() => answerJSON(200, JSON.stringify({ dir: join(root, 'home', '.config', 'polyforge'),
    profiles: [{ profile: 'default', state: 'serving' }, { profile: 'lab', state: 'serving' }],
    index: [{ profile: 'default', workspace: shared, projects: ['alpha'] }, { profile: 'lab', workspace: shared, projects: ['beta'] }] }))));
  router.registerRoute('GET', '/status', 'host', served(() => answerJSON(200, JSON.stringify({ version: 'dev', workflows_dir: lanes, queue: {}, jobs: [] }))));
  return router;
}

before(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'station-pf-')));
  const config = join(root, 'home', '.config', 'polyforge');
  mkdirSync(config, { recursive: true });
  mkdirSync(join(root, 'shared'));
  mkdirSync(join(root, 'data'));
  mkdirSync(join(root, 'sock'));
  writeFileSync(join(config, 'cli.toml'), `server = "http://hub.invalid:1"\napi_key = "k-host"\n\n[workspace.${JSON.stringify(join(root, 'shared'))}]\nprojects = ["alpha"]\n`,
    { mode: 0o600 });
  writeFileSync(join(config, 'cli-lab.toml'), `server = "http://lab.invalid:1"\napi_key = "k-lab"\n\n[workspace.${JSON.stringify(join(root, 'shared'))}]\nprojects = ["beta"]\n`,
    { mode: 0o600 });
  env = { HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home', '.config'), POLYFORGE_DATA_DIR: join(root, 'data'),
    PF_DAEMON_SOCKET: join(root, 'sock', 'station.sock'), PATH: process.env.PATH ?? '/usr/bin:/bin' };
  // The station's socket answers too (as in production, where the engine also serves it): a request that reaches it
  // left the process.
  const server = await listenStation({ socket: env.PF_DAEMON_SOCKET, router: station(overSocket), tokens: { resolve: () => null } });
  close = () => server.close();
});

after(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

test('a directory several Cells map: the lane listing reads the station facts in process, never over the socket (forCell)', T, async () => {
  const router = station(inProcess);
  const pf = createDirectPf({ engine: () => router, env });
  const shared = join(root, 'shared');
  const result = await pf.call({ verb: 'workflows', cwd: shared }, { cwd: shared, timeoutMs: 30_000 });
  assert.equal(result.kind, 'json', JSON.stringify(result).slice(0, 400));
  const doc = (result as { value: { daemon_reachable?: boolean; workflows_dir?: string; project_cells?: Record<string, string> } }).value;
  assert.deepEqual(doc.project_cells, { alpha: 'default', beta: 'lab' }, 'the directory is the shared one');
  assert.deepEqual(overSocket, [], 'no request leaves the process');
  assert.ok(inProcess.includes('|GET /status'), inProcess.join('\n'));
  assert.equal(doc.daemon_reachable, true);
  assert.equal(doc.workflows_dir, lanes);
});

test("no engine: a Cell's engine face and its AIHub both refuse DAEMON-410 with the page's sentence (U6)", T, async () => {
  const down = 'default Cell (cli.toml): workspace /gone: stat /gone: no such file or directory';
  const pf = createDirectPf({ engine: () => null, down: () => down, env });
  const sentence = 'pf 执行引擎未运行：default AIHub (cli.toml): workspace /gone: stat /gone: no such file or directory。在设置里修正配置后，它会自动重新启动。';
  for (const call of [{ verb: 'watch', profile: 'default', wi: 'wi_1' }, { verb: 'whoami', profile: 'default' }] as const) {
    const result = await pf.call(call, { cwd: root, timeoutMs: 30_000 });
    assert.ok(result.kind === 'refused' && result.code === 'DAEMON-410' && result.detail === sentence, `${call.verb}: ${JSON.stringify(result)}`);
  }
  // cell add keeps its meaning: no engine answers, so the Cell is saved and applied at the next start — never refused
  const added = await pf.call({ verb: 'cell add', profile: 'second', server: 'https://hub-2.example.test', modelSource: 'shared-default', apiKey: 'k-new' },
    { cwd: root, timeoutMs: 30_000 });
  assert.ok(existsSync(join(root, 'home', '.config', 'polyforge', 'cli-second.toml')));
  assert.ok(!(added.kind === 'refused' && added.code), JSON.stringify(added));
  rmSync(join(root, 'home', '.config', 'polyforge', 'cli-second.toml'));
  // a configuration write (what Settings fixes a refused start with) stands, and applies at the next start
  const written = await pf.call({ verb: 'config set', host: true, key: 'step_tiers.strong', value: '["pi:fixture/strong"]' }, { cwd: root, timeoutMs: 30_000 });
  assert.equal(written.kind, 'json', JSON.stringify(written));
  assert.deepEqual((written as { value: { outcomes: { status: string }[] } }).value.outcomes.map(o => o.status), ['not-running']);
});
