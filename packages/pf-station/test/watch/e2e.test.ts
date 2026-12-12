// e2e.test.ts — TS pf against the TS station over the unix socket (polyforge#286 dev.29 E3, G2 ahead of E6's
// assembly): the station is E0's socket face (listenStation) with the watch rows registered on the Go-golden Cell of
// conformance/tables/e3-golden/; the CLI is C6's `pf watch` (@polyforge/pf/kernel run) in a child process whose
// environment is sealed to the test's temp dir (HOME, XDG_*, PF_DAEMON_SOCKET only: the real cli.toml and station
// are out of reach). `--json` prints the station's body as-is, so stdout must equal the dev.28 daemon's recorded
// answer byte for byte.
// GET /profiles (the CLI's Host index read, E5's row) is answered by this test with the empty index the CR goldens
// recorded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, decode } from '../../../contract/index.ts';
import { execFile } from 'node:child_process';
import { Router, answerJSON, type Hub } from '../../../../apps/station/src/routes/index.ts';
import { listenStation } from '../../../../apps/station/src/server/index.ts';
import { registerWatch, type WatchObserve } from '../../src/watch/index.ts';
import { T, fakeCell, fakeHub, fakeRT, tempDir, testFns } from './fixtures.ts';

const FIXTURE = fileURLToPath(new URL('../../../../conformance/tables/e3-golden/', import.meta.url));

interface Golden {
  path: string;
  status: number;
  body: string;
}

const quietObserve: WatchObserve = {
  markClosing: () => {},
  progress: async () => null,
  events: () => ({ append: async () => {}, sinceAfter: async () => [], lastSeq: async () => 0 }),
};

const PF = fileURLToPath(new URL('./testdata/pf.ts', import.meta.url));

/** Runs the TS pf with exactly env (nothing inherited) in cwd; never rejects. */
function runPf(argv: readonly string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--conditions=source', PF, ...argv], { env, cwd, timeout: 20_000 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

test('TS pf watch --once / --transcript --json against the TS station print the Go daemon\'s answers', T, async (t) => {
  const root = await tempDir(t);
  const ws = join(root, 'ws');
  await cp(join(FIXTURE, 'capsule'), join(ws, 'capsules', 'proj-7'), { recursive: true });
  const item = decode(api.WorkItem, await readFile(join(FIXTURE, 'item.json'), 'utf8'));
  const goldens = new Map((JSON.parse(await readFile(join(FIXTURE, 'goldens.json'), 'utf8')) as Golden[]).map((g) => [g.path, g]));
  const cell: Hub = { profile: 'default' };
  const router = new Router({ hubs: { resolve: () => cell } });
  router.registerRoute('GET', '/profiles', 'host', async () => answerJSON(200, '{"profiles":[],"index":[]}'));
  const watchCell = fakeCell({
    rt: fakeRT(),
    hub: fakeHub([item]),
    plan: () => ({
      workspaceFor(p: string) {
        if (p !== 'proj') throw new Error(`project ${p} is not mapped`);
        return ws;
      },
    }),
    obs: quietObserve,
  });
  registerWatch(router, { cell: () => watchCell, fns: testFns() });
  const socket = join(root, 'run', 'pf.sock');
  const server = await listenStation({ socket, router, tokens: { resolve: () => null } });
  t.after(() => server.close());

  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_RUNTIME_DIR: join(root, 'run'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    PF_DAEMON_SOCKET: socket,
  };
  const pf = (...argv: string[]) => runPf(argv, env, root);

  for (const [argv, path] of [
    [['watch', 'wi_e3g1', '--once', '--json'], '/jobs/wi_e3g1/watch?after=0'],
    [['watch', 'wi_e3g1', '--transcript', '--json'], '/jobs/wi_e3g1/transcript'],
    [['watch', 'wi_e3g1', '--transcript', '--step', 'build', '--max-chars', '5', '--json'], '/jobs/wi_e3g1/transcript?step=build&max_chars=5'],
  ] as const) {
    const got = await pf(...argv);
    assert.equal(got.stderr, '', argv.join(' '));
    assert.equal(got.code, 0, argv.join(' '));
    assert.equal(got.stdout, goldens.get(path)!.body, argv.join(' '));
  }
  // the unknown work item: the station's CORE-404 reaches the CLI's error face
  const nope = await pf('watch', 'wi_e3nope', '--once', '--json');
  assert.notEqual(nope.code, 0);
  assert.match(nope.stderr + nope.stdout, /work item wi_e3nope is unknown or unreadable at aihub/);
});
