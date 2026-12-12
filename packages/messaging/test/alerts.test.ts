// carries: packages/messaging/src/alerts.ts
// GET /api/alerts, the phone's read of the open alert records: every serving Cell's AIHub through the station's
// in-process pf (`pf fleet alerts`), each Cell's records or why there are none (an AIHub before alerts, a failed read),
// a Cell not running not asked; nothing else is accepted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAlertsRoute } from '../src/alerts.ts';
import { serveRoute } from '../../../apps/workstation/service/test/data-routes.ts';
import { fakeStation, ok, refuse } from '../../../apps/workstation/service/test/station-fake.ts';

const T = { timeout: 30_000 };
const record = { id: 'alr_1', key: 'machine_lost:m-b', kind: 'machine_lost', subject: 'm-b', detail: '最后心跳在 12 分钟前', opened_at: '2026-12-07T08:00:00Z', opened_by: 'usr_a' };

async function fixture(t: TestContext, rows: [string, string][]) {
  const s = fakeStation();
  t.after(() => s.close());
  s.route('GET', '/profiles', ok({ dir: '/fixture/config', profiles: rows.map(([profile, state]) => ({ profile, state, server: `https://${profile}.example.com:443` })), index: [] }), 'host');
  s.hub('GET', '/api/v1/alerts', req => {
    if (req.profile === 'team') return ok({ alerts: [record] });
    if (req.profile === 'old') return { status: 404, text: '404 page not found' };
    if (req.profile === 'down') return refuse('CORE-500', 'database is locked');
    return ok({ alerts: [] });
  });
  const served = await serveRoute(t, createAlertsRoute({ pf: s.pf, cwd: s.root }));
  return { s, served };
}

test('each serving Cell answers its open records or why it has none; a Cell not running is not asked', T, async t => {
  const { s, served } = await fixture(t, [['team', 'serving'], ['quiet', 'degraded'], ['old', 'serving'], ['down', 'serving'], ['off', 'invalid']]);
  const { status, body } = await served.raw('/api/alerts');
  assert.equal(status, 200);
  assert.deepEqual(body, {
    cells: [
      { profile: 'team', alerts: [{ id: 'alr_1', kind: 'machine_lost', subject: 'm-b', detail: '最后心跳在 12 分钟前', openedAt: '2026-12-07T08:00:00Z' }] },
      { profile: 'quiet', alerts: [] },
      { profile: 'old', unsupported: true },
      { profile: 'down', error: '无法读取告警。' },
    ],
  });
  assert.equal(s.seen.some(line => line.startsWith('off|')), false);
});

test('only a plain GET is accepted', T, async t => {
  const { served } = await fixture(t, [['team', 'serving']]);
  assert.equal((await served.raw('/api/alerts?all=1')).status, 400);
  assert.equal((await served.raw('/api/alerts', { method: 'POST', body: {} })).status, 405);
  assert.equal((await served.raw('/api/alerts/x')).status, 404);
});
