// fleet-live.test.ts (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §2.5, §6 dev.31 acceptance 6): `pf fleet live` reads
// AIHub's GET /api/v1/fleet/live through the station's /aihub proxy; a step or task agent's token is refused there,
// before anything is forwarded — the guard's own refusal on the proxy row, and through the Router a DAEMON-403 that
// never reaches the Cell's hub. A human session's request is forwarded as is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenRegistry, type Claims } from '../../../../packages/identity/src/index.ts';
import { asPfError } from '@polyforge/kernel';
import { guardRefusal, identify } from '@polyforge/identity';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { Router, type StationRoute } from '@polyforge/identity';
import { answerJSON, type Identity } from '@polyforge/contract/host';

const T = { timeout: 5_000 };
const disp: Claims = { cell: 'default', wi: 'wi_a', step: 's1', round: 1, spawnN: 1, kind: 'step' };
const task: Claims = { cell: 'default', wi: 'wi_t', step: 'task_7', round: 0, spawnN: 1, kind: 'task' };
const PATH = '/aihub/api/v1/fleet/live';

test('GET /aihub/api/v1/fleet/live: a step or task token is refused on the proxy row; the user face passes', T, () => {
  const rows: StationRoute[] = (() => {
    const r = new Router({ hubs: { resolve: (profile) => ({ profile }) } });
    for (const row of STATION_ROUTES) r.registerRoute(row.method, row.path, row.scope, async () => answerJSON(200, '{}'));
    return r.routes();
  })();
  const proxy = rows.find((x) => x.scope === 'host' && x.path === '/aihub/{path...}');
  assert.ok(proxy && !proxy.userOnly, 'the proxy also serves authenticated project butlers');
  const reg = new TokenRegistry();
  const decide = (auth: string | undefined): string => {
    let id: Identity;
    try {
      id = identify('GET', PATH, auth, undefined, reg);
    } catch (e) {
      return asPfError(e)?.detail ?? String(e);
    }
    return guardRefusal('GET', PATH, id, proxy);
  };
  assert.equal(
    decide('Bearer ' + reg.mint(disp)),
    `GET ${PATH} refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — this route serves a human session only (agents hold no AIHub access)`,
  );
  assert.equal(
    decide('Bearer ' + reg.mint(task)),
    `GET ${PATH} refused: the caller belongs to the task process tree of task_7 — this route serves a human session only (agents hold no AIHub access)`,
  );
  assert.equal(decide(undefined), '', 'a human session (no token) is forwarded');
  assert.equal(decide('Bearer ' + reg.mint({ ...disp, kind: 'butler', project: 'demo' })), '');
});
