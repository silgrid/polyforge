// A step process on a native host reaches the host's own engine and configuration, never the
// account's: the station is assembled from the state directories named by the environment
// (POLYFORGE_DATA_DIR=<state>/engine, POLYFORGE_CONFIG_DIR=<state>/config, no launch flag pointing
// anywhere), and the dispatch hands the step PF_DAEMON_SOCKET (<state>/engine/daemon.sock) and
// POLYFORGE_CONFIG_DIR (<state>/config) — stepEnv strips every inherited POLYFORGE_*, so the
// dispatch must carry them. A stand-in Pi (the session-script fixture) writes what it was handed
// into the capsule; the assertion reads it back.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatLane } from '@polyforge/workflow';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from '../../src/headless.ts';

const T = { timeout: 60_000 };
const script = fileURLToPath(new URL('../../../../packages/session/test/fixtures/session-script.mjs', import.meta.url));

test('a step process is handed the host\'s own socket and config directory, not the account\'s', T, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-step-env-'));
  const home = join(root, 'home');
  const state = join(home, '.local/state/polyforge/station');
  const factory = join(root, 'lanes');
  const remote = join(root, 'remote');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root,
    env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '--quiet', '--bare', '--initial-branch', 'main', join(remote, 'wi_local.git'));
  const headerMarker = 'the-step-checklist-marker';
  const principlesMarker = 'the-working-principles-marker';
  await mkdir(join(factory, '_shared'), { recursive: true });
  await writeFile(join(factory, '_shared/step-header.md'), `# 步骤会话速查\n\n${headerMarker}\n`);
  await writeFile(join(factory, '_shared/principles.md'), `# Principles\n\n${principlesMarker}\n`);
  await mkdir(join(factory, 'sample'), { recursive: true });
  await writeFile(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  await writeFile(join(factory, 'sample', 'work.md'), 'step');
  await mkdir(join(state, 'config'), { recursive: true });
  const config = join(state, 'config/config.toml');
  const item = { id: 'wi_local', project: 'demo', slug: 'demo#1', bundle_name: 'sample', seq: 1, status: 'ready', goal: 'test' };
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (data: unknown, status = 200) => ({ status, body: JSON.stringify(data) });
    if (uri.includes('/ready-queue')) return json({ items: [{ ...item }] });
    if (uri.endsWith('/claim')) return json({ claim: { repos: [] }, work_item: { ...item, lane_pin: JSON.parse(body.toString()).lane_pin } });
    if (uri.endsWith('/session-end')) return json({});
    if (uri.endsWith('/attrs')) return json(item);
    if (uri.includes('/work-items/')) return json(item);
    return json({ items: [], machines: [] });
  });
  later(t, () => rm(root, { recursive: true, force: true }));
  await writeFile(config, `[hub.default]
server = "${hub.url}"
api_key = "fixture"
[workspace."${root}"]
name = "ws"
project.demo.hub = "default"
`, { mode: 0o600 });
  // A starting station kills every process on the host that carries its machine id and one of its tickets, so a step
  // that really runs needs a machine id no other test's station has.
  const launch = parseEngineArgs(['--config', config, '--data-dir', join(root, 'data'), '--workflows-dir', factory,
    '--git-remote-base', remote, '--server', hub.url, '--api-key', 'fixture', '--machine-id', basename(root),
    '--heartbeat-every', '0', '--pi-bin', script]);
  const env = { HOME: home, PATH: process.env.PATH,
    POLYFORGE_DATA_DIR: join(state, 'engine'), POLYFORGE_CONFIG_DIR: join(state, 'config') };
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const services = headless(launch, { env, home, cwd: root, log });
  const engine = await createEngine(launch, { env, home, cwd: root, log }, services);
  later(t, () => engine.shutdown('test'));
  await engine.start();
  async function call(path: string, body?: unknown) {
    const res = await engine.router.dispatch({ method: body ? 'POST' : 'GET', path, body: body ? Buffer.from(JSON.stringify(body)) : null },
      { kind: 'user', profile: 'default' });
    const doc = JSON.parse(Buffer.from(res.body).toString());
    assert.equal(res.status, 200, `${path}: ${doc.detail ?? ''}`);
    return doc;
  }
  const queued = await call(`/jobs/${encodeURIComponent(item.slug)}/claim`, {});
  // a step session's working directory is its capsule, where the stand-in writes its launch record
  const launches = join(queued.capsule_path, 'launches');
  await call('/run/start', { wi: item.slug });
  const ended = Promise.withResolvers<void>();
  const stopWatching = services.bus.subscribe([`run/default/${item.id}`], null, message => {
    if (!('reset' in message) && message.kind === 'step.ended') ended.resolve();
  });
  await call('/agent/start', { role: 'step', wi: item.id, step: 'work' });
  const stepSession = [...services.sessions.store.sessions.values()].find(session => session.dispatch === 'step');
  if (stepSession) later(t, () => services.sessions.stop({ kind: 'user' }, { id: stepSession.id }));
  // The step's end is handled in the background after its session closes; wait for it before the engine and directory go.
  // The stop above runs after this wait: a session stopped before its own end reports none.
  later(t, async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([ended.promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the step end was not processed')), 10_000);
        timer.unref();
      })]);
    } finally {
      clearTimeout(timer);
      stopWatching();
    }
  });
  let handed: { socket: string; configDir: string; workspaces?: string; step?: string } | undefined;
  const records: { socket: string; configDir: string; workspaces?: string; step?: string }[] = [];
  for (let i = 0; i < 200 && !handed; i++) {
    const text = (await readFile(launches, 'utf8').catch(() => '')).trim();
    if (text) records.push(...text.split('\n').map(line => JSON.parse(line) as { socket: string; configDir: string; workspaces?: string; step?: string }));
    handed = records.findLast(entry => entry.step === 'work');
    if (!handed) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(handed, `the step process never started\n${logs.join('\n')}\nlaunches:\n${records.map(r => JSON.stringify(r)).join('\n')}`);
  assert.equal(handed.socket, join(state, 'engine/daemon.sock'), 'the socket is the account\'s, not the state directory\'s');
  assert.equal(handed.configDir, join(state, 'config'), 'the config directory is the account\'s, not the state directory\'s');
  assert.equal(handed.workspaces, JSON.stringify([root]), 'the step carries only the registered workspaces');
  const fakepi = join(queued.capsule_path, 'logs/fakepi.jsonl');
  let prompt = '';
  for (let i = 0; i < 200 && !prompt.includes(headerMarker); i++) {
    prompt = await readFile(fakepi, 'utf8').catch(() => '');
    if (!prompt.includes(headerMarker)) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(prompt.includes(headerMarker), `the Pi prompt carries the step checklist\n${logs.join('\n')}\nfakepi:\n${prompt}`);
  assert.ok(prompt.includes(principlesMarker), `the Pi prompt carries the working principles\nfakepi:\n${prompt}`);
});
