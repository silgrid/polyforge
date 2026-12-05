// monitor_v4v8.test.ts — Go: internal/polyforge/observe/monitor_v4v8_test.go (polyforge#286 dev.29 D3d): the V8
// gate-repair regression at the monitor level — the local-gitlink precheck refusal classifies as
// push_poisoned_local (never push_failed); its retries are bounded by the push backoff (backpressure.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import { EvPushFailed, EvPushPoisonedLocal } from '../../src/observe/events.ts';
import type { PushFunc } from '../../src/observe/monitor.ts';
import { FakeHandle, SEC, T, bodyOf, eventsOf, newTestMonitor, pushed, soon, writeExec } from './fake.ts';

function containsAll(s: string, ...subs: string[]): boolean {
  return subs.every((sub) => s.includes(sub));
}

test('TestPushPoisonedLocalClassifiesItsOwnEvent', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.push = (async () =>
      pushed(
        '',
        false,
        new PfError(ERROR_CODES.ErrGitGitlink, 'LOCAL_GITLINK_DETECTED: staged gitlink (mode 160000) at poison — cleanup omitted'),
      )) as PushFunc;
  });
  writeExec(m, 1, 'code');
  await soon(3 * SEC, 'a poisoned-local classification event', async () => (await eventsOf(m, EvPushPoisonedLocal)).length >= 1);
  const n = (await eventsOf(m, EvPushFailed)).length;
  assert.equal(n, 0, 'the local precheck refusal must never surface as push_failed');
  // The event carries the not-an-M8-failure rationale for the reader.
  const e = (await eventsOf(m, EvPushPoisonedLocal))[0]!;
  const body = bodyOf(e) as { error?: string; detail?: string } | undefined;
  assert.ok(body !== undefined, `body: ${JSON.stringify(e.body)}`);
  assert.ok(
    containsAll(body.error ?? '', 'LOCAL_GITLINK_DETECTED') && containsAll(body.detail ?? '', 'M8'),
    `event must carry the error and the exclusion rationale: ${JSON.stringify(body)}`,
  );
});
