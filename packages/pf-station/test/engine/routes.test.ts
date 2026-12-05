// routes (polyforge#286 dev.30 ROUTES): the assembled station's three Host routes that also answer for one Cell —
// GET /status, POST /ops/config, POST /config/reload — pinned on a real in-process engine (createEngine + start, a
// hermetic environment, an AIHub address nothing listens on): the Host face without a profile, the named Cell's own
// answer with one, DAEMON-404 for an unknown profile, an agent's view, and ServeMux's 405 for another method. Run it in
// a network namespace (tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, type EngineHost } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import type { Identity } from '../../src/routes/index.ts';

const T = { timeout: 60_000 };
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));

const user = (profile = ''): Identity => ({ kind: 'user', profile });
const agent = (kind: 'step' | 'task', cell: string): Identity => ({ kind, claims: { cell, wi: 'wi_1', step: kind === 'task' ? 'tsk_1' : 'build', round: 1, spawnN: 1, kind } });

interface World {
  dir: string;
  engine: EngineHost;
  call(method: string, path: string, id: Identity, body?: string): Promise<{ status: number; headers: Record<string, string>; text: string; json(): any }>;
}

/** A station with the default Cell and a second Cell "alpha", both started; nothing listens at their AIHub. */
async function world(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-routes-'));
  const home = join(dir, 'home');
  const conf = join(dir, 'conf');
  const workspace = join(dir, 'ws');
  await mkdir(home, { recursive: true });
  await mkdir(conf, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(conf, 'cli.toml'), `[workspace."${workspace}"]\nprojects = ["p"]\n`, { mode: 0o600 });
  await writeFile(join(conf, 'cli-alpha.toml'), `server = "http://127.0.0.1:9"\napi_key = "k-alpha"\n`, { mode: 0o600 });
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' };
  const launch = parseEngineArgs([
    '--socket', join(dir, 'd.sock'), '--data-dir', join(dir, 'data'), '--config', join(conf, 'cli.toml'), '--server', 'http://127.0.0.1:9',
    '--api-key', 'k-routes', '--machine-id', 'm-routes', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0',
  ]);
  const engine = await createEngine(launch, { env, home, cwd: dir, log: () => {} });
  await engine.start();
  return {
    dir,
    engine,
    async call(method, path, id, body) {
      const res = await engine.router.dispatch({ method, path, body: body === undefined ? null : Buffer.from(body) }, id);
      const text = Buffer.from(res.body ?? []).toString('utf8');
      return { status: res.status, headers: res.headers ?? {}, text, json: () => JSON.parse(text) };
    },
  };
}

async function dispose(w: World): Promise<void> {
  await w.engine.shutdown('test');
  await rm(w.dir, { recursive: true, force: true });
}

test('GET /status: the Host aggregate without a profile (and for an agent), the named Cell\'s own snapshot with one', T, async () => {
  const w = await world();
  try {
    const agg = await w.call('GET', '/status', user());
    assert.equal(agg.status, 200, agg.text);
    assert.deepEqual(agg.json().cells.map((c: any) => c.profile), ['default', 'alpha']);
    assert.ok(agg.json().background_model_calls, 'the aggregate carries the Host counts');
    for (const id of [agent('step', 'alpha'), agent('task', 'default')]) {
      const a = await w.call('GET', '/status', id);
      assert.equal(a.status, 200, a.text);
      assert.deepEqual(a.json().cells.map((c: any) => c.profile), ['default', 'alpha'], `${id.kind}: the aggregate, whatever its Cell`);
    }
    for (const profile of ['default', 'alpha']) {
      const own = await w.call('GET', '/status', user(profile));
      assert.equal(own.status, 200, own.text);
      assert.equal(own.json().cells, undefined, `${profile}: a Cell's own snapshot names no Cells`);
      assert.equal(own.json().background_model_calls, undefined);
      assert.equal(own.json().machine_id === 'm-routes', profile === 'default', `${profile}: its own machine id`);
    }
    const ghost = await w.call('GET', '/status', user('ghost'));
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
    assert.match(ghost.json().detail, /ghost/);
    const head = await w.call('HEAD', '/status', user('alpha'));
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  } finally {
    await dispose(w);
  }
});

test('POST /ops/config: the Host switch and ceiling without a profile, the named Cell\'s own with one; agents refused', T, async () => {
  const w = await world();
  try {
    const host = await w.call('POST', '/ops/config', user(), '{"max":3}');
    assert.equal(host.status, 200, host.text);
    assert.deepEqual(host.json(), { auto: false, max: 3 });
    assert.equal((await w.call('GET', '/status', user())).json().queue.max_concurrent, 3, 'the Host ceiling');
    const empty = await w.call('POST', '/ops/config', user(), '{}');
    assert.equal(empty.status, 400);
    assert.deepEqual(empty.json(), { code: 'DAEMON-400', detail: 'ops config requires auto and/or max' });
    const bad = await w.call('POST', '/ops/config', user(), 'not json');
    assert.equal(bad.status, 400);
    assert.equal(bad.json().code, 'DAEMON-400');
    assert.doesNotMatch(bad.json().detail, /^decode: /, 'the Host decodes with decodeBody');

    const own = await w.call('POST', '/ops/config', user('alpha'), '{"max":2}');
    assert.equal(own.status, 200, own.text);
    assert.deepEqual(own.json(), { auto: false, max: 2 });
    assert.equal((await w.call('GET', '/status', user('alpha'))).json().queue.max_concurrent, 2, 'alpha\'s own ceiling');
    assert.equal((await w.call('GET', '/status', user('default'))).json().queue.max_concurrent, 3, 'the default Cell untouched');
    const ownEmpty = await w.call('POST', '/ops/config', user('default'), '{}');
    assert.equal(ownEmpty.status, 400);
    assert.deepEqual(ownEmpty.json(), { code: 'DAEMON-400', detail: 'ops config requires auto and/or max' });
    const ownBad = await w.call('POST', '/ops/config', user('default'), 'not json');
    assert.equal(ownBad.status, 400);
    assert.match(ownBad.json().detail, /^decode: /, 'a Cell decodes with decodeChecked');
    const ghost = await w.call('POST', '/ops/config', user('ghost'), '{"max":2}');
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
    for (const id of [agent('step', 'default'), agent('task', 'alpha')]) {
      const r = await w.call('POST', '/ops/config', id, '{"max":2}');
      assert.equal(r.status, 403, r.text);
      assert.match(r.json().detail, /this route serves a human session only/);
    }
  } finally {
    await dispose(w);
  }
});

test('POST /config/reload: no profile or "default" reloads the default Cell, another profile is the Host\'s to apply', T, async () => {
  const w = await world();
  try {
    const none = await w.call('POST', '/config/reload', user());
    assert.equal(none.status, 200, none.text);
    const def = await w.call('POST', '/config/reload', user('default'));
    assert.equal(def.status, 200, def.text);
    assert.deepEqual(def.json(), none.json(), 'no profile is the default Cell');
    assert.ok(Array.isArray(none.json().outcomes));
    const alpha = await w.call('POST', '/config/reload', user('alpha'));
    assert.equal(alpha.status, 200, alpha.text);
    assert.ok(Array.isArray(alpha.json().outcomes));
    const ghost = await w.call('POST', '/config/reload', user('ghost'));
    assert.equal(ghost.status, 404, ghost.text);
    assert.equal(ghost.json().code, 'DAEMON-404');
    for (const id of [agent('step', 'default'), agent('task', 'default')]) {
      const r = await w.call('POST', '/config/reload', id);
      assert.equal(r.status, 403, r.text);
      assert.match(r.json().detail, /this route serves a human session only/);
    }
  } finally {
    await dispose(w);
  }
});

test('another method on the three paths is ServeMux\'s 405 with Allow; an unknown profile is still DAEMON-404 first', T, async () => {
  const w = await world();
  try {
    for (const [method, path, allow] of [['POST', '/status', 'GET, HEAD'], ['GET', '/ops/config', 'POST'], ['GET', '/config/reload', 'POST'], ['PUT', '/config/reload', 'POST']]) {
      for (const profile of ['', 'alpha']) {
        const r = await w.call(method!, path!, user(profile));
        assert.equal(r.status, 405, `${method} ${path} @${profile}: ${r.text}`);
        assert.equal(r.text, 'Method Not Allowed\n');
        assert.equal(r.headers['allow'], allow);
      }
    }
    const ghost = await w.call('POST', '/status', user('ghost'));
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json().code, 'DAEMON-404');
  } finally {
    await dispose(w);
  }
});
