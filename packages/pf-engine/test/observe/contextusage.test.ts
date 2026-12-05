// contextusage.test.ts — Go: internal/polyforge/observe/contextusage_test.go (polyforge#286 dev.29 D3d): the status
// and watch faces read the current dispatch's step-session context usage, from the session transcript the dispatch's
// harness writes, and follow the dispatch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { OutcomeResult, type Thresholds } from '../../src/supervise/index.ts';
import type { LocateLive, Monitor } from '../../src/observe/monitor.ts';
import { FakeHandle, HOUR, SEC, T, newTestMonitor, soon, tempDir } from './fake.ts';

const ctxTS = '2026-01-02T03:04:05.000Z';

/** Go: piUsageLine — a pi reply whose usage totals tokens. */
function piUsageLine(tokens: number): string {
  return (
    `{"type":"message","id":"r1","timestamp":${JSON.stringify(ctxTS)},"message":{"role":"assistant","content":[{"type":"text","text":"ok"}],` +
    `"provider":"example-gateway","model":"model-a","usage":{"input":${tokens},"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":${tokens}},"stopReason":"stop"}}\n`
  );
}

/** Go: claudeUsageLine — a main-chain claude reply counting tokens (all input). */
function claudeUsageLine(model: string, tokens: number): string {
  return (
    `{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":${JSON.stringify(ctxTS)},"message":{"id":"m1","role":"assistant","model":${JSON.stringify(model)},` +
    `"content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":${tokens},"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}\n`
  );
}

/** Go: ctxIs — c reads tokens/model/as_of exactly. */
function ctxIs(c: protocol.ContextUsage | null, tokens: number, model: string): boolean {
  return c !== null && c.tokens !== undefined && c.tokens !== null && Number(c.tokens) === tokens && (c.model ?? '') === model && (c.as_of ?? '') === ctxTS;
}

/** Go: both — soon(ok(activity().Context) && ok(liveProgress().Context)). */
async function both(m: Monitor, what: string, ok: (c: protocol.ContextUsage | null) => boolean): Promise<void> {
  await soon(5 * SEC, what, async () => ok((await m.activity()).context) && ok((await m.liveProgress()).context));
}

const th: Thresholds = { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: HOUR };

test('TestContextUsageFollowsTheDispatch', T, async (t) => {
  const dir = tempDir(t);
  const piPath = join(dir, 'pi-session.jsonl');
  const claudePath = join(dir, 'claude-session.jsonl');
  writeFileSync(piPath, piUsageLine(1200));
  writeFileSync(claudePath, claudeUsageLine('claude-model-x', 3215));
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h, (c) => {
    c.locateLive = async (_capsuleDir, _spawnAt, harness, session) => {
      if (harness === 'pi') return piPath;
      if (harness === 'claude' && session === 'sess-2') return claudePath;
      return '';
    };
  });

  m.link.fact({ kind: 'step_started', step: 'build', spawnN: 1, model: 'model-a', harness: 'pi', startedAt: m.link.clock(), thresholds: th });
  await both(m, 'dispatch 1 reads its pi session', (c) => ctxIs(c, 1200, 'example-gateway/model-a'));

  // 40 characters after the last usage: pi's estimate adds 10.
  appendFileSync(
    piPath,
    `{"type":"message","id":"t1","timestamp":"${ctxTS}","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"0123456789012345678901234567890123456789"}]}}\n`,
  );
  await both(m, 'an appended record is read on the next read', (c) => ctxIs(c, 1210, 'example-gateway/model-a'));

  // The next step's dispatch reads its own (claude) session.
  m.link.fact({
    kind: 'step_started',
    step: 'review',
    spawnN: 2,
    model: 'claude-model-x',
    harness: 'claude',
    harnessSession: 'sess-2',
    startedAt: m.link.clock(),
    thresholds: th,
  });
  await both(m, 'dispatch 2 reads the claude session', (c) => ctxIs(c, 3215, 'claude-model-x'));

  m.link.fact({ kind: 'step_ended', step: 'review', spawnN: 2, outcome: OutcomeResult, exitCode: 0 });
  await both(m, 'no dispatch: no context', (c) => c === null);
});

test('TestContextUsageUnknownWithoutTranscript', T, async (t) => {
  const cases: { name: string; locate: LocateLive | null }[] = [
    { name: 'nothing located', locate: async () => '' },
    { name: 'no locator', locate: null },
  ];
  for (const tc of cases) {
    await t.test(tc.name, T, async (t) => {
      const { m } = await newTestMonitor(t, new FakeHandle('att_1'), (c) => {
        c.locateLive = tc.locate;
      });
      m.link.fact({ kind: 'step_started', step: 'build', spawnN: 1, model: 'm', harness: 'pi', startedAt: m.link.clock(), thresholds: th });
      await soon(5 * SEC, 'dispatch adopted', async () => (await m.activity()).inDispatch && (await m.liveProgress()).inDispatch);
      const a = (await m.activity()).context;
      assert.equal(a, null, `activity context without a transcript: ${JSON.stringify(a)}, want null`);
      const p = (await m.liveProgress()).context;
      assert.equal(p, null, `progress context without a transcript: ${JSON.stringify(p)}, want null`);
    });
  }
});

// TestContextUsagePercentFromReportedWindow: when the dispatch's harness reported its model's context window
// (claude's result.modelUsage, through the tracker), the reading carries the window and the percent; another model's
// window does not apply, and unknown tokens leave the percent out.
test('TestContextUsagePercentFromReportedWindow', T, async (t) => {
  const path = join(tempDir(t), 'claude-session.jsonl');
  writeFileSync(path, claudeUsageLine('claude-model-x', 50000));
  const { m } = await newTestMonitor(t, new FakeHandle('att_1'), (c) => {
    c.locateLive = async () => path;
  });
  m.link.fact({
    kind: 'step_started',
    step: 'build',
    spawnN: 1,
    model: 'claude-model-x',
    harness: 'claude',
    harnessSession: 'sess-1',
    startedAt: m.link.clock(),
    thresholds: th,
  });
  const none = (v: number | null | undefined): boolean => v === undefined || v === null;
  await both(m, 'no window reported yet', (c) => ctxIs(c, 50000, 'claude-model-x') && none(c!.window) && none(c!.percent));

  const tr = m.link.tracker(1);
  tr.contextWindow('claude-model-other', 100000);
  await both(m, "another model's window does not apply", (c) => ctxIs(c, 50000, 'claude-model-x') && none(c!.window) && none(c!.percent));

  tr.contextWindow('claude-model-x', 200000);
  await both(
    m,
    'the reported window and the percent',
    (c) => ctxIs(c, 50000, 'claude-model-x') && !none(c!.window) && Number(c!.window) === 200000 && !none(c!.percent) && c!.percent === 25,
  );

  // a compaction that reported nothing: the window stays, no percent
  appendFileSync(
    path,
    `{"type":"system","subtype":"compact_boundary","isSidechain":false,"uuid":"b1","timestamp":"${ctxTS}","compactMetadata":{"trigger":"auto","preTokens":50000}}\n`,
  );
  await both(
    m,
    'unknown tokens: the window only',
    (c) => c !== null && none(c.tokens) && none(c.percent) && !none(c.window) && Number(c.window) === 200000 && c.model === 'claude-model-x',
  );
});
