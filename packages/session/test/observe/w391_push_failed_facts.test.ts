// w391_push_failed_facts.test.ts — Go: internal/polyforge/observe/w391_push_failed_facts_test.go (polyforge#286
// dev.29 D3d): a chain push the hub refused for its blob limit is recorded as push_failed naming the unpushed range
// and the refused paths, beside the error text that names them too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { OversizeRefusal, type RefusedBlob } from '../../../pf-engine/src/gitops/index.ts';
import { EvPushFailed } from '../../src/observe/events.ts';
import type { PushFunc } from '../../src/observe/monitor.ts';
import { FakeHandle, SEC, T, bodyOf, eventsOf, newTestMonitor, pushed, soon, writeExec } from './fake.ts';

test('TestW391PushFailedNamesTheOversizePathAndRange', T, async (t) => {
  const h = new FakeHandle('att_1');
  const refusal = new OversizeRefusal(
    16777216,
    '1111111111111111111111111111111111111111..2222222222222222222222222222222222222222',
    [{ path: 'artifacts/ci/trace.zip', blob: '3333333333333333333333333333333333333333', size: 30347165, commit: '4444444444444444444444444444444444444444' }],
    new PfError(ERROR_CODES.ErrGitInternal, 'remote: aihub: blob exceeds the 16777216-byte limit'),
  );
  const { m } = await newTestMonitor(t, h, (c) => {
    c.push = (async () => pushed('', false, refusal)) as PushFunc;
  });
  writeExec(m, 1, 'code');
  await soon(3 * SEC, 'a push_failed event', async () => (await eventsOf(m, EvPushFailed)).length >= 1);
  const body = bodyOf((await eventsOf(m, EvPushFailed))[0]!) as { error: string; range: string; oversize?: RefusedBlob[] };
  assert.ok(
    body.range === refusal.range && body.oversize?.length === 1,
    `push_failed must carry the range and the refused path: ${JSON.stringify(body)}`,
  );
  assert.deepEqual(body.oversize[0], refusal.blobs[0], `push_failed must carry the range and the refused path: ${JSON.stringify(body)}`);
  assert.ok(
    body.error.includes('artifacts/ci/trace.zip') && body.error.includes(refusal.range),
    `the error text must name the path and the range: ${JSON.stringify(body.error)}`,
  );
});
