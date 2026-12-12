// The per-dispatch Tracker (polyforge#286 dev.29 D3c). Ports of the Go tracker tests of supervise_test.go and
// subagent_test.go, and the Tracker half of claude_test.go's context-window test. Where the Go test drove a
// translator, the TS test drives the Tracker with the signals that translator produced: recorded in the R11
// parsed.json for a fixture stream, or, for an inline record, the signals claude.go / pi.go map it to (named
// beside each). The translator half of those tests is HX1's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sink } from '../../../harness/src/index.ts';
import { CauseModelHung, CauseToolHung, type Tracker } from '../../src/supervise/index.ts';
import { summarizeTool } from '../../src/supervise/tracker.ts';
import { FixClock, HOUR, MIN, SEC, feedSignals, judgeAt, judgeNow, newTrackerAt, recordedStream, unix } from './helpers.ts';

const at = (d: Date, ms: number): Date => new Date(d.getTime() + ms);

test('TestTrackerLiveProgressSummaryFilesAndCount', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, {});
  tr.toolStart('c1', 'bash', '{"command":"go test ./internal/..."}');
  c.advance(5 * SEC);
  tr.toolEnd('c1', 'bash');
  for (const p of ['a.go', 'b.go', 'a.go', 'c.go', 'd.go', 'e.go', 'f.go']) {
    tr.toolStart('w-' + p, 'edit', `{"path":"${p}","old":"x","new":"y"}`);
    tr.toolEnd('w-' + p, 'edit');
  }
  tr.toolStart('r1', 'read', '{"path":"ignored.go"}'); // reads are not changes
  tr.toolEnd('r1', 'read');
  tr.toolStart('c2', 'grep', '{"pattern":"TODO","path":"."}');
  c.advance(9 * SEC);
  const s = tr.snapshot(c.now);
  assert.equal(s.toolCalls, 10);
  assert.deepEqual(s.recentFiles, ['a.go', 'c.go', 'd.go', 'e.go', 'f.go']); // a.go re-edited moves last, then b.go drops out
  assert.equal(s.tools.length, 1);
  assert.equal(s.tools[0]!.summary, 'grep .');
});

test('TestSummarizeTool', { timeout: 5_000 }, () => {
  const cases: [string, string, string, string][] = [
    ['bash', '{"command":"make build"}', 'make build', ''],
    ['bash', '{"argv":["go","test","./..."]}', 'go test ./...', ''],
    ['edit', '{"path":"x/y.go","old":"a","new":"b"}', 'edit x/y.go', 'x/y.go'],
    ['write', '{"file_path":"z.md","content":"c"}', 'write z.md', 'z.md'],
    ['grep', '{"pattern":"TODO"}', 'grep TODO', ''],
    ['custom', 'not json', 'custom', ''],
  ];
  for (const [name, args, summary, path] of cases) {
    assert.deepEqual(summarizeTool(name, args), { summary, path }, `${name} ${args}`);
  }
});

test('TestNewModelActivityClearsStaleLastError', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, {});
  tr.errorSeen('429 rate limit (retried)');
  assert.notEqual(tr.snapshot(c.now).lastError, '');
  tr.waitingModel();
  assert.equal(tr.snapshot(c.now).lastError, '', 'a new turn clears the stale error');
  tr.errorSeen('again');
  tr.modelOutput('thinking');
  assert.equal(tr.snapshot(c.now).lastError, '', 'new model output clears the stale error');
});

test('TestClaudeResultReportsContextWindow (Tracker half)', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: HOUR, toolMs: HOUR, stepTimeoutMs: HOUR });
  assert.equal(tr.snapshot(c.now).contextWindows, null);
  tr.contextWindow('claude-model-x', 200000);
  tr.contextWindow('claude-model-small', 0); // a non-positive report is ignored
  tr.contextWindow('', 5);
  assert.deepEqual(tr.snapshot(c.now).contextWindows, new Map([['claude-model-x', 200000]]));
  tr.contextWindow('claude-model-x', 1000000); // a later result replaces the value
  assert.deepEqual(tr.snapshot(c.now).contextWindows, new Map([['claude-model-x', 1000000]]));
});

// --- sub-agent calls (subagent_test.go) ---

/** Go: lifeOnly — the negative control folds a sub-agent's inner activity into plain life. */
function lifeOnly(tr: Tracker): Sink {
  return new Proxy(tr, {
    get(target, prop) {
      if (prop === 'toolActive') return () => target.alive();
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

for (const [label, fixture, tool] of [
  ['claude Agent', 'claude-subagent-call.jsonl', 'Agent'],
  ['pi subagent', 'pi-subagent-call.jsonl', 'subagent'],
] as const) {
  test(`TestSubagentCallIsJudgedOnItsSilence/${label}`, { timeout: 10_000 }, () => {
    const X = 10 * MIN;
    const Y = 30 * MIN;
    const cadence = 8 * MIN;
    const th = { silenceMs: X, toolMs: Y, stepTimeoutMs: 24 * HOUR };
    const c = new FixClock(unix(1000));
    const tr = newTrackerAt(c, th);
    const twin = newTrackerAt(c, th);
    const twinSink = lifeOnly(twin);
    let started: Date | null = null;
    let twinHung = false;
    let inner = 0;
    for (const l of recordedStream(fixture).lines) {
      if (tr.snapshot(c.now).tools.length > 0) {
        c.advance(cadence);
        inner++;
      } else {
        c.advance(SEC);
      }
      feedSignals(tr, l.signals, l.raw);
      feedSignals(twinSink, l.signals, l.raw);
      if (started === null && tr.snapshot(c.now).tools.length > 0) started = c.now;
      for (const t of [c.now, c.add(cadence - SEC)]) {
        assert.equal(judgeAt(tr, t), null, 'the working sub-agent was judged dead');
        if (judgeAt(twin, t)?.cause === CauseToolHung) twinHung = true;
      }
    }
    assert.ok(started !== null && inner >= 5, `the fixture never started the ${tool} call (${inner} inner records)`);
    assert.ok(c.now.getTime() - started.getTime() >= 2 * Y, 'the replay ran the call past 2×Y');
    assert.ok(twinHung, 'negative control: without the tool clock the same replay must be tool_hung');
    const last = c.now;
    assert.equal(judgeAt(tr, at(last, Y - SEC)), null);
    const v = judgeAt(tr, at(last, Y));
    assert.equal(v?.cause, CauseToolHung);
    for (const want of [tool, 'silent for 30m0s', 'last inner activity']) assert.ok(v.evidence.includes(want), v.evidence);
  });
}

test('TestPiPlainToolUpdatesKeepTheWholeRunClock (pi bash tool_execution_update = alive)', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 24 * HOUR });
  tr.toolStart('c1', 'bash', '{"command":"make test"}');
  for (let i = 0; i < 6; i++) {
    c.advance(5 * MIN);
    tr.alive();
  }
  assert.equal(judgeNow(c, tr)?.cause, CauseToolHung);
});

test('TestParallelSubagentsAreJudgedEachOnItsOwnSilence', { timeout: 5_000 }, () => {
  const Y = 30 * MIN;
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: Y, stepTimeoutMs: 24 * HOUR });
  tr.toolStart('a', 'Agent', '{"description":"unit u1"}');
  tr.toolStart('b', 'Agent', '{"description":"unit u2"}');
  tr.toolActive('b');
  for (let i = 0; i < 5; i++) {
    c.advance(5 * MIN);
    tr.toolActive('a');
    assert.equal(judgeNow(c, tr), null, `at +${5 * (i + 1)}m both are inside Y`);
  }
  c.advance(5 * MIN); // b silent for 30m, a for 5m
  const v = judgeNow(c, tr);
  assert.equal(v?.cause, CauseToolHung);
  assert.ok(v.evidence.includes('unit u2'), v.evidence);
  assert.equal(
    v.evidence,
    'sub-agent call "Agent" silent for 30m0s since its last inner activity, running 30m0s in total (bound 30m0s); args: {"description":"unit u2"}',
  );
  const tr2 = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: Y });
  tr2.toolActive('gone');
  const s = tr2.snapshot(c.now);
  assert.equal(s.workSignals, 1);
  assert.equal(s.tools.length, 0);
});

test('TestClaudeRealAgentCallReplay (Tracker half)', { timeout: 10_000 }, () => {
  const Y = 30 * MIN;
  const gap = 20 * MIN;
  const c = new FixClock(unix(1000));
  const th = { silenceMs: 10 * MIN, toolMs: Y, stepTimeoutMs: 24 * HOUR };
  const tr = newTrackerAt(c, th);
  const twin = newTrackerAt(c, th);
  const twinSink = lifeOnly(twin);
  let started: Date | null = null;
  let twinHung = false;
  for (const l of recordedStream('claude-real-agent-call.jsonl').lines) {
    c.advance(l.raw.includes('"parent_tool_use_id":"toolu_') ? gap : SEC);
    feedSignals(tr, l.signals, l.raw);
    feedSignals(twinSink, l.signals, l.raw);
    if (tr.snapshot(c.now).tools.length === 0) continue;
    if (started === null) started = c.now;
    for (const t of [c.now, c.add(gap - SEC)]) {
      assert.equal(judgeAt(tr, t), null, 'the working Agent call was judged');
      if (judgeAt(twin, t)?.cause === CauseToolHung) twinHung = true;
    }
  }
  assert.ok(started !== null && c.now.getTime() - started.getTime() >= 2 * Y, 'the replay runs the call past 2×Y');
  assert.ok(twinHung, 'the twin must be tool_hung');
});

test('TestToolActiveMovesOnlyASubagentCall', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, { silenceMs: 10 * MIN, toolMs: 30 * MIN, stepTimeoutMs: 24 * HOUR });
  tr.toolStart('c1', 'bash', '{"command":"make test"}');
  for (let i = 0; i < 7; i++) {
    c.advance(5 * MIN);
    tr.toolActive('c1');
  }
  assert.equal(judgeNow(c, tr)?.cause, CauseToolHung);
});

/**
 * Go: parallelCalls — a turn that starts a plain tool and a sub-agent call side by side, as the signals each
 * translator maps the records to (claude.go: an assistant record is alive + its tool_use starts; a tool_result
 * user record is tool_end(id, "") + waiting; a record whose parent_tool_use_id names the call is tool_active.
 * pi.go: tool_execution_start/end/update(subagent); message_end and turn_end are alive; turn_start is alive +
 * waiting).
 */
const parallelCalls = [
  {
    name: 'claude',
    subagent: 'Agent',
    start: (s: Sink) => {
      s.alive();
      s.toolStart('toolu_bash', 'Bash', '{"command":"go test ./..."}');
      s.toolStart('toolu_agent', 'Agent', '{"description":"self-review","subagent_type":"general-purpose"}');
    },
    plainReturns: (s: Sink) => {
      s.toolEnd('toolu_bash', '');
      s.waitingModel();
    },
    inner: (s: Sink) => s.toolActive('toolu_agent'),
    subagentEnds: (s: Sink) => {
      s.toolEnd('toolu_agent', '');
      s.waitingModel();
    },
  },
  {
    name: 'pi',
    subagent: 'subagent',
    start: (s: Sink) => {
      s.toolStart('call_bash', 'bash', '{"command":"go test ./..."}');
      s.toolStart('call_sub', 'subagent', '{"task":"self-review"}');
    },
    plainReturns: (s: Sink) => s.toolEnd('call_bash', 'bash'),
    inner: (s: Sink) => s.toolActive('call_sub'),
    subagentEnds: (s: Sink) => {
      s.toolEnd('call_sub', 'subagent');
      s.alive(); // message_end (toolResult)
      s.alive(); // turn_end (toolUse)
      s.alive(); // turn_start
      s.waitingModel();
    },
  },
];

for (const pc of parallelCalls) {
  test(`TestParallelToolThenWorkingSubagentIsNeverModelHung/${pc.name}`, { timeout: 5_000 }, () => {
    const X = 10 * MIN;
    const c = new FixClock(unix(1000));
    const tr = newTrackerAt(c, { silenceMs: X, toolMs: 30 * MIN, stepTimeoutMs: 24 * HOUR });
    pc.start(tr);
    c.advance(8 * SEC);
    pc.plainReturns(tr);
    assert.equal(tr.snapshot(c.now).tools.length, 1, 'the sub-agent call is the one running tool');
    for (let i = 0; i < 15; i++) {
      for (const t of [c.now, c.add(MIN - SEC)]) assert.equal(judgeAt(tr, t), null, 'the sub-agent still works');
      c.advance(MIN);
      pc.inner(tr);
    }
    c.advance(SEC);
    pc.subagentEnds(tr);
    const ended = c.now;
    assert.equal(judgeAt(tr, at(ended, X - SEC)), null);
    const v = judgeAt(tr, at(ended, X));
    assert.equal(v?.cause, CauseModelHung);
    assert.ok(v.evidence.includes('waiting for the model for 10m0s'), v.evidence);
  });

  test(`TestParallelToolThenSilentSubagentIsToolHung/${pc.name}`, { timeout: 5_000 }, () => {
    const X = 10 * MIN;
    const Y = 30 * MIN;
    const c = new FixClock(unix(1000));
    const tr = newTrackerAt(c, { silenceMs: X, toolMs: Y, stepTimeoutMs: 24 * HOUR });
    pc.start(tr);
    c.advance(8 * SEC);
    pc.plainReturns(tr);
    for (let i = 0; i < 12; i++) {
      c.advance(MIN);
      pc.inner(tr);
    }
    const last = c.now;
    for (const d of [X, Y - SEC]) assert.equal(judgeAt(tr, at(last, d)), null, `silent for ${d}ms`);
    const v = judgeAt(tr, at(last, Y));
    assert.equal(v?.cause, CauseToolHung);
    for (const want of [pc.subagent, 'silent for 30m0s', 'last inner activity']) assert.ok(v.evidence.includes(want), v.evidence);
  });
}
