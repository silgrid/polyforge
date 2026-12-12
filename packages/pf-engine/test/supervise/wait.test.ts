// The wait-call counter (polyforge#286 dev.29 D3c). Ports of wait_test.go: the leading-sleep and `wait`-builtin
// detectors, the Tracker's counters, the measured wait-form fold and hand-out, the replay of both harness
// shapes (their recorded R11 signals) and the real pi session's absence of wait calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sink } from '../../../harness/src/index.ts';
import { CauseToolHung, Tracker, WaitFormSleep, WaitFormWait, defaultSilence, fillDefaults, judge, type Snapshot } from '../../src/supervise/index.ts';
import { summarizeTool } from '../../src/supervise/tracker.ts';
import {
  detectWaitBuiltinCall,
  detectWaitCall,
  isBashTool,
  maxPendingWaitCalls,
  maxWaitArgv,
  maxWaitSeconds,
  waitBuiltin,
} from '../../src/supervise/wait.ts';
import { FixClock, MIN, SEC, feedSignals, newTrackerAt, readFixtureLines, recordTime, recordedStream, replaySignal, unix } from './helpers.ts';

const runes = (s: string): number => [...s].length;

test('TestLeadingSleepDetection', { timeout: 5_000 }, () => {
  const long = 'sleep 600 && ' + 'x'.repeat(200);
  const cases: [string, string, string, boolean, number][] = [
    ['bare leading sleep', 'bash', 'sleep 60', true, 60],
    ["Claude Code's tool name", 'Bash', 'sleep 60', true, 60],
    ['followed by the check', 'bash', 'sleep 120 && gh pr checks 7', true, 120],
    ['separator without space', 'bash', 'sleep 90;make check', true, 90],
    ['newline ends the operands', 'bash', 'sleep 45\nmake check', true, 45],
    ['surrounding whitespace is trimmed', 'bash', '\n\t  sleep 30 ', true, 30],
    ['seconds suffix', 'bash', 'sleep 5s', true, 5],
    ['minutes suffix', 'bash', 'sleep 1m', true, 60],
    ['hours suffix', 'bash', 'sleep 0.5h', true, 1800],
    ['operands sum as sleep(1) does', 'bash', 'sleep 1m 30s', true, 90],
    ['fraction above the floor rounds', 'bash', 'sleep 3.5', true, 4],
    ['tab after sleep', 'bash', 'sleep\t10', true, 10],
    ['trailing comment', 'bash', 'sleep 20 # let CI start', true, 20],
    ["a redirection's descriptor is not an operand", 'bash', 'sleep 30 2>/dev/null', true, 30],
    ['stdout descriptor', 'bash', 'sleep 20 1>out.log', true, 20],
    ['descriptor redirect, then a pipe', 'bash', 'sleep 30 2>&1 | tee wait.log', true, 30],
    ['input descriptor', 'bash', 'sleep 15 0</dev/null', true, 15],
    ['redirection without a descriptor', 'bash', 'sleep 45 >/dev/null', true, 45],
    ['a suffixed operand glued to a redirection stays an operand', 'bash', 'sleep 30s>/dev/null', true, 30],
    ['argv excerpt is cut, the sleep still counts', 'bash', long, true, 600],

    ['the floor itself is not a wait call', 'bash', 'sleep 3', false, 0],
    ['below the floor', 'bash', 'sleep 2 && git fetch', false, 0],
    ['zero', 'bash', 'sleep 0', false, 0],
    ['in a condition loop (legal)', 'bash', 'until curl -sf localhost:8080; do sleep 30; done', false, 0],
    ['in a for loop (legal)', 'bash', 'for i in 1 2 3; do make check && break; sleep 60; done', false, 0],
    ['not the first word', 'bash', 'cd build && sleep 45', false, 0],
    ['in a subshell', 'bash', '(sleep 60; make check)', false, 0],
    ['shell-evaluated operand', 'bash', 'sleep $WAIT', false, 0],
    ['one bad operand refuses all', 'bash', 'sleep 60 later', false, 0],
    ['no operand', 'bash', 'sleep', false, 0],
    ['a lone number glued to a redirection is its descriptor', 'bash', 'sleep 30>/dev/null', false, 0],
    ['no operand before the separator', 'bash', 'sleep && make', false, 0],
    ['glued operand', 'bash', 'sleep60', false, 0],
    ['another command named like it', 'bash', 'sleepy 60', false, 0],
    ['signed operand', 'bash', 'sleep +60', false, 0],
    ['exponent operand', 'bash', 'sleep 1e3', false, 0],
    ['infinity', 'bash', 'sleep infinity', false, 0],
    ['not a bash tool', 'read', 'sleep 60', false, 0],
  ];
  const at = unix(1000);
  for (const [name, tool, command, want, seconds] of cases) {
    const w = detectWaitCall('c1', tool, command, at);
    assert.equal(w !== null, want, `${name}: ${JSON.stringify(command)}`);
    if (w === null) continue;
    assert.equal(w.form, WaitFormSleep, name);
    assert.equal(w.seconds, seconds, name);
    assert.equal(w.toolCallId, 'c1', name);
    assert.equal(w.at.getTime(), at.getTime(), name);
    assert.ok(runes(w.argv) <= maxWaitArgv && command.trim().startsWith(w.argv), `${name}: argv ${w.argv}`);
  }
  assert.equal(runes(detectWaitCall('c', 'bash', 'sleep 9 # ' + 'é'.repeat(300), at)!.argv), maxWaitArgv);
  assert.equal(detectWaitCall('c', 'bash', 'sleep 99999999999999999999', at)?.seconds, maxWaitSeconds);
});

/** Go: w135Command — 36 background spin loops, six test runs, `kill $pids` and a blocking `wait`. */
const w135Command = `cd /ws/capsules/w135/repos/polyforge; GOWORK=off go test -c -o /tmp/w135-test.bin ./test/ && cd test && pids=""; for i in $(seq 1 36); do (nice -n 0 sh -c 'while :; do :; done') & pids="$pids $!"; done; for r in 1 2 3 4 5 6; do timeout 300 /tmp/w135-test.bin -test.run '^TestW105BrowserConsoleAcceptance$' -test.count=1 2>&1 | grep -E 'browser suite:|^ok|^PASS$|^FAIL$|--- FAIL' | head -3; echo "run $r done"; done; kill $pids; wait 2>/dev/null; echo cleaned`;

test('TestWaitBuiltinDetection', { timeout: 5_000 }, () => {
  const cases: [string, string, string, boolean][] = [
    ['the call', 'bash', w135Command, true],
    ['a spin loop backgrounded, then awaited', 'bash', '(while :; do :; done) & wait', true],
    ['jobs backgrounded, then awaited by pid', 'Bash', 'make a & make b &\nwait $!', true],
    ['wait after &&', 'bash', 'start-server & sleep 1 && wait', true],
    ['wait first', 'bash', 'wait', true],
    ['wait in a loop body', 'bash', 'for p in $pids; do wait $p; done', true],
    ['wait in a subshell', 'bash', '(make & wait)', true],
    ['wait in a brace group', 'bash', '{ make & wait; }', true],
    ['wait after a pipe', 'bash', 'true | wait', true],

    ['a long command with no wait', 'bash', 'go test ./... -count=1 -timeout 10m', false],
    ["a condition loop's short sleep", 'bash', 'until ready; do sleep 2; done', false],
    ['wait inside a word', 'bash', 'echo waiting', false],
    ['wait as an argument', 'bash', 'grep -n wait file.go', false],
    ['a --wait flag', 'bash', 'pf watch --wait-decision', false],
    ['await', 'bash', 'await build', false],
    ["a redirection's & is no separator", 'bash', 'make 2>&1 wait', false],
    ['&> is no separator', 'bash', 'make &>log wait', false],
    ['quoted', 'bash', 'echo "x; wait"', false],
    ['single-quoted', 'bash', "sh -c 'make & wait'", false],
    ['escaped', 'bash', '\\wait', false],
    ['in a comment', 'bash', 'make # then wait', false],
    ['not a bash tool', 'read', 'wait', false],
  ];
  const at = unix(1000);
  for (const [name, tool, command, want] of cases) {
    const w = detectWaitBuiltinCall('c1', tool, command, at);
    assert.equal(w !== null, want, `${name}: ${JSON.stringify(command)}`);
    if (w === null) continue;
    assert.equal(w.form, WaitFormWait, name);
    assert.equal(w.seconds, 0, name);
    assert.equal(w.toolCallId, 'c1', name);
    assert.ok(runes(w.argv) <= maxWaitArgv && command.trim().startsWith(w.argv), name);
  }
});

test('TestTrackerCountsWaitFormAtCallEnd', { timeout: 5_000 }, () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, {});
  const args = (cmd: string): string => JSON.stringify({ command: cmd });
  tr.toolStart('w1', 'bash', args('(while :; do :; done) & wait'));
  assert.equal(tr.snapshot(c.now).waitCalls, 0, 'a wait-form call is counted when it ends');
  c.advance(25 * SEC);
  tr.toolEnd('w1', 'bash');
  tr.toolStart('w2', 'bash', args('make & wait')); // a settle delay
  c.advance(SEC);
  tr.toolEnd('w2', 'bash');
  tr.toolStart('g', 'bash', args('go test ./... -count=1 -timeout 10m'));
  c.advance(10 * MIN);
  tr.toolEnd('g', 'bash');
  tr.toolStart('s', 'bash', args('sleep 60; wait'));
  c.advance(90 * SEC);
  tr.toolEnd('s', 'bash');
  let got = tr.takeWaitCalls();
  assert.equal(got.length, 2);
  assert.deepEqual(
    got.map((w) => [w.toolCallId, w.form, w.seconds, w.waitCalls, w.waitSeconds]),
    [
      ['w1', WaitFormWait, 25, 1, 25],
      ['s', WaitFormSleep, 60, 2, 85],
    ],
  );
  assert.equal(got[0]!.at.getTime(), unix(1000).getTime());
  assert.equal(got[0]!.argv, '(while :; do :; done) & wait');

  tr.toolStart('k', 'bash', args(w135Command));
  c.advance(29 * MIN);
  tr.finishOpenWaitCalls();
  tr.finishOpenWaitCalls();
  tr.toolEnd('k', 'bash');
  got = tr.takeWaitCalls();
  assert.equal(got.length, 1);
  assert.deepEqual([got[0]!.toolCallId, got[0]!.form, got[0]!.seconds], ['k', WaitFormWait, 29 * 60]);
  const s = tr.snapshot(c.now);
  assert.equal(s.waitCalls, 3);
  assert.equal(s.waitSeconds, 85 + 29 * 60);
});

test('TestTrackerCountsAndHandsOutWaitCallsOnce', { timeout: 5_000 }, async () => {
  const c = new FixClock(unix(1000));
  const tr = newTrackerAt(c, {});
  const ac = new AbortController();
  const early = tr.waitCallNotified(ac.signal);
  ac.abort();
  assert.equal(await early, false, 'no wait call folded yet: no wake-up');
  tr.toolStart('c1', 'bash', '{"command":"sleep 120 && gh pr checks 7"}');
  c.advance(2 * MIN);
  tr.toolEnd('c1', 'bash');
  tr.toolStart('c2', 'bash', '{"command":"until make check; do sleep 30; done"}');
  tr.toolEnd('c2', 'bash');
  tr.toolStart('c3', 'bash', '{"argv":["sleep","45"]}');
  tr.toolEnd('c3', 'bash');
  const s = tr.snapshot(c.now);
  assert.deepEqual([s.waitCalls, s.waitSeconds, s.toolCalls], [2, 165, 3]);
  assert.equal(await tr.waitCallNotified(), true, 'a folded wait call must wake the taker');
  const got = tr.takeWaitCalls();
  assert.deepEqual(
    got.map((w) => [w.toolCallId, w.seconds, w.waitCalls, w.waitSeconds]),
    [
      ['c1', 120, 1, 120],
      ['c3', 45, 2, 165],
    ],
  );
  assert.equal(got[0]!.at.getTime(), unix(1000).getTime());
  assert.equal(got[0]!.argv, 'sleep 120 && gh pr checks 7');
  assert.deepEqual(tr.takeWaitCalls(), [], 'a wait call is handed out once');
  for (let i = 0; i < maxPendingWaitCalls + 10; i++) tr.toolStart('x', 'bash', '{"command":"sleep 4"}');
  assert.equal(tr.takeWaitCalls().length, maxPendingWaitCalls, 'the pending list is bounded');
  assert.equal(tr.snapshot(c.now).waitCalls, 2 + maxPendingWaitCalls + 10, 'the counter is not');
});

const replayCases = [
  {
    fixture: 'pi-rpc-waitcall.jsonl',
    late: (s: Sink, cmd: string) => s.toolStart('late', 'bash', `{"command":"${cmd}"}`),
    calls: [
      ['sleep', 'call_w1', 300, 'sleep 300 && gh run view 42 --json status'],
      ['sleep', 'call_w3', 90, 'sleep 1m 30s\n  make check'],
      ['sleep', 'late', 3600, 'sleep 3600'],
    ],
  },
  {
    fixture: 'claude-stream-replay.jsonl',
    late: (s: Sink, cmd: string) => {
      s.alive();
      s.toolStart('late', 'Bash', `{"command":"${cmd}"}`);
    },
    calls: [
      ['sleep', 'toolu_w1', 120, 'sleep 120 && gh pr checks 7'],
      ['sleep', 'toolu_w4', 60, 'sleep 1m'],
      ['sleep', 'late', 3600, 'sleep 3600'],
    ],
  },
] as const;

for (const tc of replayCases) {
  test(`TestWaitCallsReplayBothHarnessShapes/${tc.fixture}`, { timeout: 10_000 }, () => {
    const def = fillDefaults({});
    const th = { silenceMs: defaultSilence('token'), toolMs: def.toolMs, stepTimeoutMs: def.stepTimeoutMs };
    const c = new FixClock(unix(1000));
    const tr = newTrackerAt(c, th);
    const twin = newTrackerAt(c, th);
    let fired = 0;
    const judgeAlike = (at: Date): void => {
      const a = judge(tr.snapshot(at), at, def.modelErrorGraceMs);
      const b = judge(twin.snapshot(at), at, def.modelErrorGraceMs);
      assert.equal(a?.cause, b?.cause, 'the wait calls changed the verdict');
      const s: Snapshot = { ...tr.snapshot(at), waitCalls: 0, waitSeconds: 0 };
      assert.deepEqual(judge(s, at, def.modelErrorGraceMs), a, 'Judge read the wait-call counters');
      if (a !== null) fired++;
    };
    const step = (feed: (s: Sink, renamed: boolean) => void): void => {
      c.advance(SEC);
      feed(tr, false);
      feed(twin, true);
      for (const ahead of [0, th.silenceMs, th.toolMs, th.stepTimeoutMs]) judgeAlike(c.add(ahead));
    };
    const rename = (x: string): string => x.replaceAll('sleep', 'pause');
    for (const l of recordedStream(tc.fixture).lines) {
      step((s, renamed) => (renamed ? feedSignals(s, l.signals.map(rename), rename(l.raw)) : feedSignals(s, l.signals, l.raw)));
    }
    step((s, renamed) => tc.late(s, renamed ? rename('sleep 3600') : 'sleep 3600'));
    const at = c.add(th.toolMs);
    assert.equal(judge(tr.snapshot(at), at, def.modelErrorGraceMs)?.cause, CauseToolHung, 'a leading sleep past Y is tool_hung');
    assert.ok(fired > 0, 'no rule fired at any tick: the comparison asserts nothing');
    const s = tr.snapshot(c.now);
    const got = tr.takeWaitCalls();
    assert.equal(s.waitCalls, tc.calls.length);
    assert.equal(s.waitSeconds, tc.calls.reduce((n, w) => n + w[2], 0));
    assert.deepEqual(
      got.map((w) => [w.form, w.toolCallId, w.seconds, w.argv, w.waitCalls]),
      tc.calls.map((w, i) => [...w, i + 1]),
    );
    const ts = twin.snapshot(c.now);
    assert.equal(ts.waitCalls, 0);
    assert.equal(ts.toolCalls, s.toolCalls);
  });
}

test('TestWaitCallsRealPiSessionHasNone', { timeout: 30_000 }, () => {
  const clock = new FixClock(new Date(0));
  let bash = 0;
  let waitBuiltins = 0;
  let waits = 0;
  let tr: Tracker | null = null;
  const counter: Sink = new Proxy({} as Sink, {
    get(_t, prop) {
      if (prop === 'toolStart') {
        return (id: string, name: string, args: string) => {
          if (isBashTool(name)) {
            bash++;
            if (waitBuiltin(summarizeTool(name, args).summary)) waitBuiltins++;
          }
          tr!.toolStart(id, name, args);
        };
      }
      const v = Reflect.get(tr!, prop, tr!);
      return typeof v === 'function' ? v.bind(tr!) : v;
    },
  });
  const flush = (): void => {
    if (tr === null) return;
    tr.finishOpenWaitCalls();
    waits += tr.snapshot(clock.now).waitCalls;
  };
  for (const line of readFixtureLines('pi-session-replay.jsonl')) {
    if ((JSON.parse(line) as { type?: string }).type === 'session') {
      flush();
      tr = new Tracker(1, clock.get);
    }
    if (tr === null) continue;
    clock.now = recordTime(line);
    replaySignal(counter, line);
  }
  flush();
  assert.ok(bash >= 100, `only ${bash} bash calls replayed`);
  assert.equal(waitBuiltins, 0);
  assert.equal(waits, 0);
});
