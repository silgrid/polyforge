import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cli, decode, marshal } from '../../../contract/index.ts';
import {
  DefaultMaxDurationMs, DefaultMaxTokens, MaxDurationMs, MaxTokens, ReportTailRunes, Spec, StateCapped, StateCompleted,
  StateFailed, StateInterrupted, StateRunning, Task, cloneTask, newID, promptSummary, reportTail, terminal, validID,
  validateDuration, validateTokens,
} from '../../src/task/index.ts';

const opts = { timeout: 10_000 };

function throwsText(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return '';
}

test('TestStates', opts, () => {
  for (const s of [StateCompleted, StateCapped, StateFailed, StateInterrupted]) assert.equal(terminal(s), true, s);
  assert.equal(terminal(StateRunning), false);
  assert.equal(terminal('bogus'), false);
  assert.notEqual(StateCapped, StateFailed);
});

test('task duration and token budgets enforce positive values and ceilings', opts, () => {
  assert.equal(DefaultMaxDurationMs, 40 * 60_000);
  assert.equal(DefaultMaxTokens, 1_000_000);
  assert.equal(MaxDurationMs, 60 * 60_000);
  assert.equal(MaxTokens, 1_000_000);
  for (const ms of [1_000, DefaultMaxDurationMs, MaxDurationMs]) assert.equal(throwsText(() => validateDuration(ms)), '', String(ms));
  // The duration in Go's own String() form.
  assert.equal(throwsText(() => validateDuration(2 * 60 * 60_000)), '--max-duration 2h0m0s is above the 60m ceiling');
  assert.equal(throwsText(() => validateDuration(0)), '--max-duration must be positive (got 0s)');
  assert.equal(throwsText(() => validateDuration(-1_500)), '--max-duration must be positive (got -1.5s)');
  for (const n of [1, DefaultMaxTokens, MaxTokens]) assert.equal(throwsText(() => validateTokens(n)), '', String(n));
  assert.equal(throwsText(() => validateTokens(2_000_000)), '--max-tokens 2000000 is above the 1000000 ceiling');
  assert.equal(throwsText(() => validateTokens(0)), '--max-tokens must be positive (got 0)');
});

test('TestID', opts, () => {
  const seen = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const id = newID();
    assert.ok(validID(id) && id.startsWith('task_') && id.length === 'task_'.length + 16, id);
    assert.ok(!seen.has(id), `duplicate ${id}`);
    seen.add(id);
  }
  for (const bad of ['', 'task_', 'task_0123456789abcde', 'task_0123456789ABCDEF', 'chat_0123456789abcdef', 'task_0123456789abcdef0']) {
    assert.equal(validID(bad), false, bad);
  }
});

test('TestPromptSummary', opts, () => {
  const cases: [string, string][] = [
    ['', ''],
    [' \n\t \n', ''],
    ['fix the build\nsecond line', 'fix the build'],
    ['\n\n  look around  \r\nmore', 'look around'],
    ['字'.repeat(130) + '\nnext', '字'.repeat(120)],
    ['a'.repeat(120), 'a'.repeat(120)],
    // A code point outside the BMP counts once, never split into a lone surrogate.
    ['😀'.repeat(121), '😀'.repeat(120)],
  ];
  for (const [prompt, want] of cases) assert.equal(promptSummary(prompt), want, JSON.stringify(prompt));
});

test('TestReportTail', opts, () => {
  const long = '字'.repeat(150) + 'TAIL' + '尾'.repeat(100);
  const runes = [...long];
  const cases: [string, string, string][] = [
    ['empty', '', ''],
    ['whitespace only', ' \n\t\r\n  \n', ''],
    ['single line', 'done', 'done'],
    ['last non-empty trimmed', 'first\n  the last line  \n\n \n', 'the last line'],
    ['crlf', 'one\r\ntwo\r\n', 'two'],
    ['markdown fence kept as text', 'intro\n```json\n', '```json'],
    ['markdown heading kept as text', '## Result **ok**', '## Result **ok**'],
    ['exactly 200 runes', 'é'.repeat(200), 'é'.repeat(200)],
    ['201 runes', 'x' + 'é'.repeat(200), '…' + 'é'.repeat(199)],
    ['long multi-byte line', 'head\n' + long, '…' + runes.slice(runes.length - 199).join('')],
  ];
  for (const [name, report, want] of cases) {
    const got = reportTail(report);
    assert.equal(got, want, name);
    assert.ok([...got].length <= ReportTailRunes, name);
  }
});

test('TestJSONDurationFieldsNameTheirUnit', opts, () => {
  const wall = 7_728_480_045; // 7s 728ms 480µs 45ns
  const tk: Task = {
    id: 'task_0123456789abcdef',
    spec: { project: 'demo', max_duration_ns: DefaultMaxDurationMs * 1e6, max_tokens: DefaultMaxTokens },
    state: StateCompleted,
    created_at: '0001-01-01T00:00:00Z',
    wall_consumed_ns: wall,
    tokens_consumed: 0,
  };
  const raw = marshal(Task, tk);
  const doc = JSON.parse(raw) as { spec: { max_duration_ns: number }; wall_consumed_ns: number };
  assert.equal(doc.spec.max_duration_ns, 2_400_000_000_000);
  assert.equal(doc.wall_consumed_ns, wall);
  const back = decode(Task, raw);
  assert.equal(back.spec.max_duration_ns, 2_400_000_000_000);
  assert.equal(back.wall_consumed_ns, wall);
  // A zero time is written out: a running record carries ended_at.
  assert.equal(
    raw,
    '{"id":"task_0123456789abcdef","spec":{"project":"demo","max_duration_ns":2400000000000,"max_tokens":1000000},' +
      '"state":"completed","created_at":"0001-01-01T00:00:00Z","started_at":"0001-01-01T00:00:00Z",' +
      '"ended_at":"0001-01-01T00:00:00Z","wall_consumed_ns":7728480045,"tokens_consumed":0}',
  );
});

test('the descriptors are dev.28 task.Task minus the read-only keys (E-4): same names, order and options', opts, () => {
  const names = (t: { fields?: () => readonly { name: string; omitempty?: boolean; type: { kind: string } }[] }) =>
    t.fields!().map((f) => `${f.name}:${f.type.kind}:${f.omitempty ? 'oe' : ''}`);
  assert.deepEqual(names(Task), names(cli.TaskTask));
  assert.deepEqual(names(Spec), names(cli.TaskSpec).filter((n) => !n.startsWith('read_only_tools:') && !n.startsWith('synchronous:')));
  const withKeys = '{"id":"task_00000000000000a1","spec":{"project":"p","max_duration_ns":1,"max_tokens":1,"read_only_tools":true,"synchronous":true,"analysis_of":"wi_a","analysis_retries":1,"analysis_mode":"update","analysis_round":2},"state":"completed","created_at":"2026-12-04T00:00:00Z","wall_consumed_ns":0,"tokens_consumed":0}';
  const t = decode(Task, withKeys);
  assert.equal(t.spec.project, 'p');
  for (const gone of ['read_only_tools', 'synchronous', 'analysis_of', 'analysis_retries', 'analysis_mode', 'analysis_round']) assert.ok(!marshal(Task, t).includes(gone), gone);
});

test('a record written by the earlier host reads and is written back with the same values', opts, () => {
  const old = '{"id":"task_00000000000000a1","spec":{"project":"p","prompt":"\\u003cb\\u003e","candidates":["pi:a/b"],"max_duration_ns":2400000000000,"max_tokens":1000000},'
    + '"state":"running","created_at":"2026-12-04T01:02:03.123456789Z","started_at":"2026-12-04T01:02:04+08:00","ended_at":"0001-01-01T00:00:00Z",'
    + '"wall_consumed_ns":7728480045,"tokens_consumed":12,"attempts":[{"candidate":"pi:a/b","cause":"rate_limited"}]}';
  const t = decode(Task, old);
  assert.deepEqual([t.spec.prompt, t.created_at, t.wall_consumed_ns], ['<b>', '2026-12-04T01:02:03.123456789Z', 7_728_480_045]);
  assert.deepEqual(JSON.parse(marshal(Task, t)), JSON.parse(old));
});

test('an optional display title round-trips without requiring it on old task records', opts, () => {
  const old = '{"project":"demo","max_duration_ns":1,"max_tokens":2}';
  const spec = decode(Spec, old);
  assert.equal(spec.title, undefined);
  assert.equal(marshal(Spec, spec), old);
  const withTitle = { ...spec, title: '分析 demo#42：修复登录' };
  assert.deepEqual(decode(Spec, marshal(Spec, withTitle)), withTitle);
});

test('cloneTask shares no slice or object with the original', opts, () => {
  const t: Task = {
    id: 'task_00000000000000a1', spec: { project: 'p', candidates: ['pi:a/b'], max_duration_ns: 1, max_tokens: 1 },
    state: StateRunning, created_at: '2026-12-04T00:00:00Z', wall_consumed_ns: 0, tokens_consumed: 0,
    attempts: [{ candidate: 'pi:a/b', cause: 'harness_silent' }], context: { tokens: 1, model: 'm' },
  };
  const c = cloneTask(t);
  assert.deepEqual(c, t);
  c.spec.candidates!.push('x');
  c.attempts![0]!.cause = 'x';
  c.context!.tokens = 2;
  assert.deepEqual(t.spec.candidates, ['pi:a/b']);
  assert.equal(t.attempts![0]!.cause, 'harness_silent');
  assert.equal(t.context!.tokens, 1);
});
