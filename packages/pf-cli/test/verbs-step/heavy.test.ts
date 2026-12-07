// `pf step heavy`: the command starts only once the station grants the slot, its exit status is the verb's, the
// lease rides in its environment with the call bounds shortened by the wait, the slot is released after it, and a
// wait past half the call bound hands the wait back with exit 75.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, runPf, type Seen } from './station.ts';

const T = { timeout: 30_000 };

async function withStation(answers: (verb: string, args: Record<string, unknown>) => string, fn: (env: Record<string, string>, verbs: () => string[]) => Promise<void>) {
  const st = await fakeStation((req: Seen) => {
    const c = JSON.parse(req.body || '{}') as { verb?: string; args?: Record<string, unknown> };
    return { body: answers(c.verb ?? '', c.args ?? {}) };
  });
  try {
    await fn({ PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: st.sock }, () =>
      st.seen.map((s) => (JSON.parse(s.body) as { verb: string }).verb));
  } finally {
    await st.close();
  }
}

const queued = '{"lease":"L1","granted":false,"reentrant":false,"position":2,"reason":"heavy-run slots full (1/1 running)"}';
const granted = '{"lease":"L1","granted":true,"reentrant":false,"position":0,"reason":""}';

test('pf step heavy runs the command after the grant, passes its status and releases the slot', T, async () => {
  let waits = 0;
  await withStation(
    (verb) => (verb === 'heavy.enter' ? queued : verb === 'heavy.wait' ? (++waits < 2 ? queued : granted) : '{}'),
    async (env, verbs) => {
      const r = await runPf(['step', 'heavy', '--', 'sh', '-c', 'echo "lease=$PF_HEAVY_LEASE window=$PF_TOOL_WINDOW_MS"; exit 3'], { ...env, PF_TOOL_WINDOW_MS: '1200000' });
      assert.equal(r.code, 3, r.stderr);
      const m = /lease=L1 window=(\d+)/.exec(r.stdout);
      assert.ok(m, r.stdout);
      assert.ok(Number(m[1]) <= 1_200_000 && Number(m[1]) > 1_100_000, m[1]);
      assert.equal(r.stderr.split('\n').filter((l) => l.startsWith('pf step heavy: queued at position 2')).length, 1, r.stderr);
      assert.deepEqual(verbs(), ['heavy.enter', 'heavy.wait', 'heavy.wait', 'heavy.release']);
    },
  );
});

test('a re-entered slot runs at once with no lease of its own and nothing to release', T, async () => {
  await withStation(
    () => '{"lease":"","granted":true,"reentrant":true,"position":0,"reason":""}',
    async (env, verbs) => {
      const r = await runPf(['step', 'heavy', 'sh', '-c', 'echo "[$PF_HEAVY_LEASE]"'], { ...env, PF_HEAVY_LEASE: 'OUTER' });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '[OUTER]\n');
      assert.deepEqual(verbs(), ['heavy.enter']);
    },
  );
});

test('still queued past half the call bound: exit 75, nothing run, the place kept', T, async () => {
  await withStation(
    (verb) => (verb === 'heavy.enter' || verb === 'heavy.wait' ? queued : '{}'),
    async (env, verbs) => {
      const r = await runPf(['step', 'heavy', '--', 'sh', '-c', 'echo ran'], { ...env, BASH_MAX_TIMEOUT_MS: '2000' });
      assert.equal(r.code, 75, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /still queued after 1 s; the place is kept for 90 s — run the same line again/);
      assert.equal(verbs().includes('heavy.release'), false);
    },
  );
});

test('pf step heavy without a command is refused before any call', T, async () => {
  await withStation(() => '{}', async (env, verbs) => {
    const r = await runPf(['step', 'heavy', '--'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /the command to run is required/);
    assert.deepEqual(verbs(), []);
  });
});
