// registry-unreachable (polyforge#286 dev.31 REG-HOST; workflow-design §5.2): a step or task agent reaches none of
// the AIHub workflow registry's routes — the /aihub proxy refuses its token DAEMON-403 for every one of them
// (read or write), and the step's hub verbs (its only AIHub path, stephub.ts) name none of them. The claim's fetch
// by content hash is the daemon's own (the Cell's credential), never a step's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { TokenRegistry, type Claims } from '@polyforge/pf-engine/token';
import { asPfError } from '@polyforge/pf-core/errors';
import { guardRefusal, identify } from '../../src/guard/index.ts';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { Router, answerJSON, type Identity } from '../../src/routes/index.ts';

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
  ['GET', '/api/v1/projects/proj/workflows?kind=schedule'],
  ['PUT', '/api/v1/projects/proj/workflows/my-lane'],
  ['DELETE', '/api/v1/projects/proj/workflows/my-lane'],
  ['POST', '/api/v1/work-items'],
  ['PATCH', '/api/v1/work-items/wi_x'],
  ['POST', '/api/v1/work-items/wi_x/repin'],
  ['POST', '/api/v1/work-items/wi_x/claim'],
];

test('every registry route through /aihub refuses a step or task token DAEMON-403 (agents hold no AIHub access)', T, () => {
  const reg = new TokenRegistry();
  const r = new Router({ cells: { resolve: (profile) => ({ profile }) } });
  for (const row of STATION_ROUTES) r.registerRoute(row.method, row.path, row.scope, async () => answerJSON(200, '{}'));
  const proxy = r.routes().find((x) => x.scope === 'host' && x.path === '/aihub/{path...}');
  assert.ok(proxy?.userOnly, 'the /aihub proxy serves a human session only');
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

test("a step's hub verbs (its one AIHub path) name no registry route", T, () => {
  assert.deepEqual([...stepcall.HubVerbs], ['get', 'list', 'file', 'attrs', 'wrap-attrs', 'batch']);
});
