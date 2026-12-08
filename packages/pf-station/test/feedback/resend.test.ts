// resend.test.ts — the station's feedback resend: an empty outbox costs no network; a due report is sent and logged;
// one not yet due waits; a new station (a restart) picks up what the last one left; two looks at once send once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fb from '@polyforge/pf-core/feedback';
import { FeedbackResender } from '../../src/feedback/index.ts';

const T = { timeout: 20_000 };

test('the resend looks without the network while the outbox is empty, then sends a due report once, across a restart', T, async () => {
  const data = mkdtempSync(join(tmpdir(), 'station-fb-'));
  try {
    let clock = Date.parse('2026-12-08T10:00:00Z');
    const now = () => new Date(clock);
    let calls = 0;
    let up = false;
    const fetchFn: fb.Fetch = async () => {
      calls++;
      if (!up) throw new Error('connect ECONNREFUSED');
      return { status: 201, text: async () => JSON.stringify({ feedback_id: 'fb_1', work_item_slug: 'polyforge#3', merged: false }) };
    };
    const logs: string[] = [];
    const first = new FeedbackResender({ dataDir: data, fetch: fetchFn, now, log: (l) => logs.push(l) });
    await first.look();
    assert.equal(calls, 0);

    const root = fb.feedbackRoot(data);
    fb.enqueue(root, 'https://hub.example.invalid', fb.reportOf({ summary: 'stuck' }, 'r1'), now());
    await first.look();
    assert.equal(calls, 1);
    assert.equal(fb.readBox(root, fb.OutboxDir)[0]!.attempts, 1);
    await first.look();
    assert.equal(calls, 1, 'not due before its wait ends');
    first.stop();

    clock += 5 * 60_000;
    up = true;
    const second = new FeedbackResender({ dataDir: data, fetch: fetchFn, now, log: (l) => logs.push(l) });
    await Promise.all([second.look(), second.look()]);
    assert.equal(calls, 2);
    assert.equal(fb.readBox(root, fb.SentDir)[0]!.id, 'r1');
    assert.ok(!fb.outboxHasMail(root));
    assert.deepEqual(logs, ['station: feedback r1 sent (polyforge#3)']);
    second.stop();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
