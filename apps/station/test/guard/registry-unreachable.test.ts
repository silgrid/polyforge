// registry-unreachable (polyforge#286 dev.31 REG-HOST; workflow-design §5.2): a step or task agent reaches none of
// the AIHub workflow registry's routes — the /aihub proxy refuses its token DAEMON-403 for every one of them
// (read or write), and the step's hub verbs (its only AIHub path, stephub.ts) name none of them. The claim's fetch
// by content hash is the daemon's own (the Cell's credential), never a step's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBus } from '@polyforge/events';
import { Guard, HubVerbs, runTools, Slots } from '@polyforge/execution';
import { TokenRegistry, type Claims } from '../../../../packages/identity/src/index.ts';
import { asPfError } from '@polyforge/kernel';
import { guardRefusal, identify } from '@polyforge/identity';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { Router } from '@polyforge/identity';
import { answerJSON, type Identity } from '@polyforge/contract/host';

const T = { timeout: 5_000 };
const disp: Claims = { cell: 'default', wi: 'wi_a', step: 's1', round: 1, spawnN: 1, kind: 'step' };
const task: Claims = { cell: 'default', wi: 'wi_t', step: 'task_7', round: 0, spawnN: 1, kind: 'task' };
const hex = 'ab'.repeat(32);

/** The registry's routes, the lane installs and the market's switch included, as the /aihub proxy would forward them. */
const REGISTRY: readonly [string, string][] = [
  ['GET', '/api/v1/workflows'],
  ['GET', '/api/v1/workflows?include_deleted=1'],
  ['GET', '/api/v1/workflows/my-lane'],
  ['GET', '/api/v1/workflows/my-lane/versions/2'],
  ['GET', `/api/v1/workflow-archives/${hex}`],
  ['POST', '/api/v1/workflows/my-lane/versions'],
  ['DELETE', '/api/v1/workflows/my-lane'],
  ['GET', '/api/v1/lane-installs'],
  ['PUT', '/api/v1/lane-installs/my-lane'],
  ['DELETE', '/api/v1/lane-installs/my-lane'],
  ['GET', '/api/v1/market'],
  ['PUT', '/api/v1/market'],
  ['POST', '/api/v1/work-items'],
  ['PATCH', '/api/v1/work-items/wi_x'],
  ['POST', '/api/v1/work-items/wi_x/repin'],
  ['POST', '/api/v1/work-items/wi_x/claim'],
];

test('every registry route through /aihub refuses a step or task token DAEMON-403 (agents hold no AIHub access)', T, () => {
  const reg = new TokenRegistry();
  const r = new Router({ hubs: { resolve: (profile) => ({ profile }) } });
  for (const row of STATION_ROUTES) r.registerRoute(row.method, row.path, row.scope, async () => answerJSON(200, '{}'));
  const proxy = r.routes().find((x) => x.scope === 'host' && x.path === '/aihub/{path...}');
  assert.ok(proxy && !proxy.userOnly);
  const butler = { kind: 'butler', claims: { ...disp, kind: 'butler', project: 'project' } } as const;
  assert.equal(guardRefusal('GET', '/aihub/api/v1/workflows', butler, proxy), '');
  for (const claims of [disp, task]) {
    const auth = 'Bearer ' + reg.mint(claims);
    for (const [method, path] of REGISTRY) {
      const full = '/aihub' + path;
      let id: Identity;
      try {
        id = identify(method, full, auth, undefined, reg);
      } catch (e) {
        assert.equal(asPfError(e)?.code, 'DAEMON-403', `${claims.kind} ${method} ${full}`);
        continue;
      }
      const why = guardRefusal(method, full, id, proxy!);
      assert.match(why, /agents hold no AIHub access/, `${claims.kind} ${method} ${full}: ${why}`);
    }
  }
  // the human session passes the guard (AIHub then judges its key)
  assert.equal(guardRefusal('GET', '/aihub/api/v1/workflows', { kind: 'user', profile: '' }, proxy!), '');
});

test("a step's hub verbs (its one AIHub path) name no registry route", T, async t => {
  const root = mkdtempSync(join(tmpdir(), 'step-verbs-'));
  const hub = 'default', bus = createBus();
  const guard = new Guard({ root, hub, bus, slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60_000,
    stop: async () => {}, message: async () => undefined, pendingwrites: { enqueue: async () => {} } });
  t.after(async () => { await guard.close(); rmSync(root, { recursive: true, force: true }); });
  const verbs = ['get', 'list', 'file', 'attrs', 'batch'];
  const denied = ['wrap-attrs', 'workflows', 'workflow-archives', 'lane-installs', 'market', 'publish', 'install'];
  assert.equal(denied.filter((name) => (HubVerbs as readonly string[]).includes(name)).length, 0,
    'no hub verb names a registry route (an unknown one is refused by the hub verb itself)');
  const step = { id: 'work', run: 'session', hub: { verbs: [...verbs, ...denied], attrs: ['result'] } };
  await guard.open('wi_a', { project: 'project', header: { lane: 'lane', steps: [step] } }, {});
  await guard.apply('wi_a', { kind: 'step.started', step: 'work', session: 'session' });
  const tools = runTools({ root, hub, guard, stepServices: { call: async (_, verb) => verb } });
  const call = (name: string) => tools.stepCall({ kind: 'step', wi: 'wi_a', session: 'session' }, { verb: `hub.${name}`, args: { ops: [], name: 'result' } });
  for (const verb of verbs) assert.equal(await call(verb), `hub.${verb}`);
});
