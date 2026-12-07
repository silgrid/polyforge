// autoanswer.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/autoanswer_*_test.go): the strict
// card parser, the reply text, the reserved identity, the protected stops, the commit (deadline, owner wins, T0
// kept over a restart, serialized with the owner's relay, the live switch and timeout) and the audit replay.
//
// The Go tests that drive a whole Run reach the automatic reply through its restart call site — a driver that
// finds the ask open parks on it in awaitParkedAsk (ask.go), which tries autoAnswer every poll — and these ports
// drive that same function over the same seeded capsule. The live dispatch's call site (supervision.go:987) is the
// loop's (D2c); the deadline test records T0 with recordAwaitingStart, the call markAwaitingOwner makes first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capsule } from '@polyforge/pf-core';
import type { Defaults } from '../../src/supervise/index.ts';
import {
  EvAutoAnswered,
  autoAnswer,
  autoAnswerProtectedStop,
  autoAnswerReplyText,
  awaitParkedAsk,
  isInvalidOwnerMessage,
  ownerMessage,
  ownerMessageLine,
  ownerMessagesOfRound,
  parseAutoAnswerCard,
  recordAwaitingStart,
  replayAutoAnswerAudit,
} from '../../src/driver/interact/index.ts';
import { newDriverCore, Workflow } from '../../src/driver/state/index.ts';
import {
  FixedClock,
  askEnv,
  asks,
  autoAnswerCardTwoRows,
  autoReplies,
  noSpawner,
  rfc,
  seedAutoAnswerCapsule,
  tempDir,
  testEnv,
  waitUntil,
  writeWorkItem,
} from './helpers.ts';

const base = '2026-11-23T00:00:00Z';
const min = 60_000;

test('TestAutoAnswerParseCard', { timeout: 10_000 }, async (t) => {
  const head = '| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n|---|---|---|---|\n';
  const cases: [name: string, text: string, want: string[] | null][] = [
    ['one strict ★/★★ table', autoAnswerCardTwoRows, ['A：JSON', 'B：两次']],
    ['prose before and after', '请裁定下面两项。\n\n' + autoAnswerCardTwoRows + '\n预期效果：按推荐继续。\n\n注意事项：第 1 行依赖第 2 行。\n', ['A：JSON', 'B：两次']],
    ['CRLF', autoAnswerCardTwoRows.replaceAll('\n', '\r\n'), ['A：JSON', 'B：两次']],
    ['surrounding whitespace', '  \n  ' + autoAnswerCardTwoRows + '  \n', ['A：JSON', 'B：两次']],
    ['escaped pipe is a literal pipe', head + '| 1. 格式 | A\\|B | 可审计 | ★ |\n', ['A|B']],
    ['inline code pipe does not split', head + '| 1. 格式 | `A|B` | 可审计 | ★ |\n', ['`A|B`']],
    ['colon separator', '| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n|:---|---|---|---:|\n| 1. 格式 | A | 可审计 | ★ |\n', ['A']],
    ['★★★★★ refuses', head + '| 1. 格式 | A | 可审计 | ★★★ |\n', null],
    ['empty star refuses', head + '| 1. 格式 | A | 可审计 |  |\n', null],
    ['hollow star refuses', head + '| 1. 格式 | A | 可审计 | ☆ |\n', null],
    ['digit star refuses', head + '| 1. 格式 | A | 可审计 | 2 |\n', null],
    ['spaced stars refuse', head + '| 1. 格式 | A | 可审计 | ★ ★ |\n', null],
    ['comment after stars refuses', head + '| 1. 格式 | A | 可审计 | ★★ 加说明 |\n', null],
    ['empty recommendation refuses', head + '| 1. 格式 |  | 可审计 | ★ |\n', null],
    ['empty reason refuses', head + '| 1. 格式 | A |  | ★ |\n', null],
    ['three columns refuses', '| 问题 | 推荐选项 | 理由 |\n|---|---|---|\n| 1. 格式 | A | 可审计 |\n', null],
    ['five columns refuses', '| 问题 | 推荐选项 | 理由 | 重点关注程度 | 备注 |\n|---|---|---|---|---|\n| 1. 格式 | A | 可审计 | ★ | x |\n', null],
    ['wrong header refuses', '| 问题 | 推荐 | 理由 | 重点关注程度 |\n|---|---|---|---|\n| 1. 格式 | A | 可审计 | ★ |\n', null],
    ['wrong header order refuses', '| 推荐选项 | 问题 | 理由 | 重点关注程度 |\n|---|---|---|---|\n| A | 1. 格式 | 可审计 | ★ |\n', null],
    ['missing separator refuses', '| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n| 1. 格式 | A | 可审计 | ★ |\n', null],
    ['no data row refuses', head, null],
    ['truncated row refuses', head + '| 1. 格式 | A | 可审计 |\n', null],
    ['fenced table refuses', '```\n' + autoAnswerCardTwoRows + '```\n', null],
    ['two tables refuse', autoAnswerCardTwoRows + '\n' + head + '| 3. 又一张 | C | 别的 | ★ |\n', null],
    ['prose pipe is no table', '选 A | B 都行。\n', null],
    ['plain prose refuses', 'lean or compatible?', null],
  ];
  for (const [name, text, want] of cases) {
    await t.test(name, () => {
      assert.deepEqual(parseAutoAnswerCard(text), want);
    });
  }
});

test('TestAutoAnswerReplyText', { timeout: 10_000 }, () => {
  assert.equal(autoAnswerReplyText(['A：JSON', 'B：两次'], 31 * min + 5_000), '自动：按推荐（超时 31m5s，owner 2026-11-23 授权）\n1. A：JSON\n2. B：两次');
  assert.ok(autoAnswerReplyText(['A'], 30 * min).includes('超时 30m0s'), 'the real 30m0s wait');
  // Go truncates the wait to the second (a fraction never reaches the text)
  assert.ok(autoAnswerReplyText(['A'], 30 * min + 999).includes('超时 30m0s'));
});

test('TestAutoAnswerIdentityIsNotOwnerAuthorization', { timeout: 10_000 }, async (t) => {
  const askAt = '2026-11-23T00:00:00Z';
  const lines: capsule.AskLine[] = [
    { at: askAt, step: 'fix', spawn: 1, kind: capsule.AskKindAsk, text: '| 问题 | 推荐选项 | 理由 | 重点关注程度 |\n|---|---|---|---|\n| 1. x | A | y | ★ |' },
    { at: '2026-11-23T00:00:01Z', step: 'fix', spawn: 1, kind: capsule.AskKindAwaiting, ask_at: askAt },
    { at: '2026-11-23T00:30:00Z', step: 'fix', spawn: 1, kind: capsule.AskKindReply, ask_at: askAt, by: capsule.AutoAnswerBy, text: 'auto' },
    { at: '2026-11-23T00:31:00Z', step: 'fix', spawn: 1, kind: capsule.AskKindMessage, by: 'alice', text: 'human' },
  ];
  const owner = ownerMessagesOfRound(lines, 'fix', null);
  assert.deepEqual(
    owner.map((l) => l.by),
    ['alice'],
    'the owner authorization set is the human message alone',
  );
  assert.equal(capsule.undelivered(lines, 'fix').length, 2, 'the delivery set carries the automatic reply and the human message');

  await assert.rejects(ownerMessageLine(await tempDir(t), 'fix', 1, 'x', capsule.AutoAnswerBy, '2026-11-23T00:32:00Z'), (e) =>
    isInvalidOwnerMessage(e),
  );
  const dir = await tempDir(t);
  const d = newDriverCore({
    wi: { id: 'wi', capsuleDir: dir },
    workflow: new Workflow({ name: 'test', steps: [{ id: 'fix' }] }),
    exec: { workflow_status: 'running', current_step: 'fix', steps: { fix: { status: capsule.StepInProgress, dispatch: 1 } } },
    execPath: '',
    cfg: { spawner: noSpawner },
  });
  await assert.rejects(ownerMessage(d, AbortSignal.timeout(5000), 'x', capsule.AutoAnswerBy), (e) => isInvalidOwnerMessage(e));
  assert.deepEqual(await asks(dir), [], 'a refused impersonation recorded nothing');
});

test('TestAutoAnswerProtectedStops', { timeout: 20_000 }, async (t) => {
  const cases: [name: string, prot: boolean, verifiable: boolean, content: string, want: boolean][] = [
    ['gate step', true, true, 'ordinary', true],
    ['protected_stop step', true, true, 'ordinary', true],
    ['unverifiable lane', false, false, 'ordinary', true],
    ['ordinary non-gate step', false, true, 'ordinary', false],
    ['confirm_plan ticket protects a non-gate step', false, true, 'ordinary\n\nconfirm_plan: true\n\n## Acceptance\n- AC1: x\n', true],
    ['backticked confirm_plan with explanation', false, true, 'the ticket says `confirm_plan: true` (plan confirmation)', true],
    ['case-insensitive confirm_plan', false, true, 'CONFIRM_PLAN = TRUE', true],
    ['a mention without true does not protect', false, true, 'confirm_plan is discussed here', false],
  ];
  for (const [name, prot, verifiable, content, want] of cases) {
    assert.equal(autoAnswerProtectedStop(prot, verifiable, content), want, name);
  }

  // a gate's ask (publish) is a protected stop: due long ago, never answered
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'publish', 1, base, true);
  const clock = new FixedClock(rfc(Date.parse(base) + 20 * min));
  let checks = 0;
  const { d } = await testEnv(
    t,
    [],
    { now: clock.now, askPollMs: 5, laneVerifiable: () => true, autoAnswerChecked: () => void checks++ },
    { dir, wiID: 'wi_run', workflow: new Workflow({ name: 'develop', maxRewinds: 4, steps: [{ id: 'publish', gate: true }] }) },
  );
  const ac = new AbortController();
  const parked = awaitParkedAsk(d, ac.signal, ask).catch(() => undefined);
  clock.advance(60 * min);
  const n0 = checks;
  await waitUntil('the due checks', () => checks >= n0 + 5);
  assert.deepEqual(autoReplies(await asks(dir), ask.at!), [], 'a protected publish stop was answered');
  ac.abort();
  await parked;
});

test('TestAutoAnswerDeadlineAndRecommendations', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, false);
  const clock = new FixedClock(base);
  const { d, log } = await askEnv(t, dir, 150, { now: clock.now });
  d.workflow.name = 'develop';
  // the live dispatch first observes the ask: its T0 is now
  await recordAwaitingStart(d, 'fix', 1, ask);
  assert.equal(capsule.awaitingSince(await asks(dir), 'fix', 1, ask.at!, BigInt(Date.parse(base)) * 1_000_000n), BigInt(Date.parse(base)) * 1_000_000n);
  // a second observation (a restart) never moves T0
  clock.advance(min);
  await recordAwaitingStart(d, 'fix', 1, ask);
  assert.equal((await asks(dir)).filter((l) => l.kind === capsule.AskKindAwaiting).length, 1, 'one T0 line');

  clock.advance(28 * min + 59_000); // T0 + 29m59s
  assert.equal(await autoAnswer(d, ask), false, 'answered before the deadline');
  assert.deepEqual(autoReplies(await asks(dir), ask.at!), []);

  clock.advance(min + 6_000); // T0 + 31m5s
  assert.equal(await autoAnswer(d, ask), true);
  const replies = autoReplies(await asks(dir), ask.at!);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, '自动：按推荐（超时 31m5s，owner 2026-11-23 授权）\n1. A：JSON\n2. B：两次');
  assert.deepEqual([replies[0]!.step, Number(replies[0]!.spawn), replies[0]!.by], ['fix', 1, capsule.AutoAnswerBy]);
  assert.equal(await autoAnswer(d, ask), false, 'the answered ask is answered once');
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1, 'the reply was duplicated');
  const events = log.of(EvAutoAnswered);
  assert.equal(events.length, 1);
  assert.deepEqual(
    [events[0]!.body.ask_at, events[0]!.body.by, events[0]!.body.elapsed, events[0]!.body.timeout],
    [ask.at, capsule.AutoAnswerBy, '31m5s', '30m0s'],
  );
});

test('TestAutoAnswerOwnerWins', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  const clock = new FixedClock(base);
  let checks = 0;
  const { d } = await askEnv(t, dir, 150, { now: clock.now, autoAnswerChecked: () => void checks++ });
  d.workflow.name = 'develop';
  await capsule.appendAsk(dir, {
    at: rfc(Date.parse(base) + 1000),
    step: 'fix',
    spawn: 1,
    kind: capsule.AskKindReply,
    ask_at: ask.at,
    text: '我用 A，但不是 JSON',
    by: 'alice',
  });
  clock.advance(60 * min);
  // the park re-reads the record: the owner's reply closed the ask, so the wait ends without an automatic reply
  await awaitParkedAsk(d, AbortSignal.timeout(5000), ask);
  assert.equal(await autoAnswer(d, ask), false);
  assert.ok(checks >= 1, 'the automatic reply was checked');
  assert.deepEqual(autoReplies(await asks(dir), ask.at!), [], 'an owner reply did not win');
});

test('TestAutoAnswerWarmColdRestart', { timeout: 30_000 }, async (t) => {
  await t.test('a restart keeps the original T0', async (t) => {
    const dir = await tempDir(t);
    const clock = new FixedClock(rfc(Date.parse(base) + 20 * min)); // restarted 20m in
    const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
    const { d } = await askEnv(t, dir, 150, { now: clock.now });
    d.workflow.name = 'develop';
    const parked = awaitParkedAsk(d, AbortSignal.timeout(10_000), ask);
    clock.advance(10 * min + 1000); // 30m1s after the original T0
    await parked; // answered by the standing authorization: the plan resumes the step
    const replies = autoReplies(await asks(dir), ask.at!);
    assert.equal(replies.length, 1);
    assert.ok(replies[0]!.text!.includes('超时 30m1s'), replies[0]!.text);
  });
  await t.test('an old wait without a trustworthy T0 is never answered', async (t) => {
    const dir = await tempDir(t);
    const clock = new FixedClock(base);
    const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, false);
    let checks = 0;
    const { d } = await askEnv(t, dir, 150, { now: clock.now, autoAnswerChecked: () => void checks++ });
    d.workflow.name = 'develop';
    const ac = new AbortController();
    const parked = awaitParkedAsk(d, ac.signal, ask).catch(() => undefined);
    clock.advance(60 * min);
    const n0 = checks;
    await waitUntil('the due checks', () => checks >= n0 + 5);
    assert.deepEqual(autoReplies(await asks(dir), ask.at!), [], 'an old wait was auto-answered');
    ac.abort();
    await parked;
  });
});

test('TestAutoAnswerOwnerRelayIsSerialized', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const clock = new FixedClock(base);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  let relay: Promise<unknown> | null = null;
  const { d } = await askEnv(t, dir, 150, { now: clock.now, laneVerifiable: () => true });
  d.cfg.autoAnswerBeforeCommit = () => {
    // inside the serialized section: the owner's relay starts now and must wait for the lock
    relay ??= ownerMessage(d, AbortSignal.timeout(5000), 'owner says', 'alice');
  };
  clock.advance(31 * min);
  await awaitParkedAsk(d, AbortSignal.timeout(10_000), ask);
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1);
  assert.ok(relay !== null, 'the owner relay ran inside the commit');
  await relay;
  const lines = await asks(dir);
  const ownerReplies = lines.filter((l) => l.kind === capsule.AskKindReply && l.ask_at === ask.at && l.by === 'alice').length;
  const messages = lines.filter((l) => l.kind === capsule.AskKindMessage && l.by === 'alice').length;
  assert.deepEqual([ownerReplies, messages], [0, 1], 'the relay waited, the ask was already answered');
});

test('TestAutoAnswerCommitFirstThenOwnerIsAMessage', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const clock = new FixedClock(base);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  const { d } = await askEnv(t, dir, 150, { now: clock.now, laneVerifiable: () => true });
  clock.advance(31 * min);
  await awaitParkedAsk(d, AbortSignal.timeout(10_000), ask);
  await ownerMessage(d, AbortSignal.timeout(5000), 'after the automatic reply', 'alice');
  const lines = await asks(dir);
  assert.equal(autoReplies(lines, ask.at!).length, 1, 'only the automatic reply answers the ask');
  assert.equal(lines.filter((l) => l.kind === capsule.AskKindMessage && l.by === 'alice').length, 1, 'the later interjection is recorded once');
});

test('TestAutoAnswerConfigDrivesBehavior', { timeout: 30_000 }, async (t) => {
  await t.test('switch off then on', async (t) => {
    const dir = await tempDir(t);
    const clock = new FixedClock(base);
    const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
    let lim: Defaults = { askWarmWindowMs: 150, askAutoReplyEnabled: false };
    let checks = 0;
    const { d } = await askEnv(t, dir, 150, {
      now: clock.now,
      laneVerifiable: () => true,
      limitsFunc: () => lim,
      autoAnswerChecked: () => void checks++,
    });
    const parked = awaitParkedAsk(d, AbortSignal.timeout(10_000), ask);
    clock.advance(60 * min);
    const n0 = checks;
    await waitUntil('the disabled checks', () => checks >= n0 + 5);
    assert.deepEqual(autoReplies(await asks(dir), ask.at!), [], 'a disabled switch answered');
    lim = { ...lim, askAutoReplyEnabled: true };
    await parked;
    const reply = autoReplies(await asks(dir), ask.at!)[0];
    assert.ok(reply?.text?.includes('超时 1h0m0s'), `reply ${reply?.text}, want the real 60m wait`);
  });
  await t.test('a longer timeout moves the deadline from the original T0', async (t) => {
    const dir = await tempDir(t);
    const clock = new FixedClock(base);
    const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
    let checks = 0;
    const { d } = await askEnv(t, dir, 150, {
      now: clock.now,
      laneVerifiable: () => true,
      limitsFunc: () => ({ askWarmWindowMs: 150, askAutoReplyTimeoutMs: 45 * min }),
      autoAnswerChecked: () => void checks++,
    });
    const parked = awaitParkedAsk(d, AbortSignal.timeout(10_000), ask);
    clock.advance(31 * min);
    const n0 = checks;
    await waitUntil('the 31m checks', () => checks >= n0 + 5);
    assert.deepEqual(autoReplies(await asks(dir), ask.at!), [], 'answered before the 45m deadline');
    clock.advance(14 * min); // T0+45m
    await parked;
    const reply = autoReplies(await asks(dir), ask.at!)[0];
    assert.ok(reply?.text?.includes('超时 45m0s'), `reply ${reply?.text}, want the real 45m wait`);
  });
});

test('TestAutoAnswerReplayAudit', { timeout: 20_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  await capsule.appendAsk(dir, {
    at: rfc(Date.parse(base) + 31 * min),
    step: 'fix',
    spawn: 1,
    kind: capsule.AskKindReply,
    ask_at: ask.at,
    by: capsule.AutoAnswerBy,
    text: autoAnswerReplyText(['A：JSON', 'B：两次'], 31 * min),
  });
  const { d, log } = await askEnv(t, dir, 150);
  await replayAutoAnswerAudit(d);
  const events = log.of(EvAutoAnswered);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.body.ask_at, events[0]!.body.elapsed], [ask.at, '31m0s']);
  assert.deepEqual(events[0]!.body.recommendations, ['A：JSON', 'B：两次'], 'the numbered lines of the reply');
  assert.equal(events[0]!.body.timeout, '30m0s', 'the replay names the default timeout');
  await replayAutoAnswerAudit(d);
  assert.equal(log.count(EvAutoAnswered), 2, 'a second replay emits the same event again (the feed dedupes)');
  assert.equal(autoReplies(await asks(dir), ask.at!).length, 1, 'the replay appended no reply');
});

test('TestAutoAnswerOnlyRunsOnStepAskPaths', { timeout: 10_000 }, async () => {
  // Go reads the driver package's call sites of autoAnswer: ask.go (the park's poll) and supervision.go (the live
  // dispatch's wait) alone. TS: the interaction module calls it from ask.ts alone; the loop module from its
  // supervision.ts alone (checked once D2c's implementation is on the integration branch).
  const { readdir, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const root = new URL('../../src/driver/', import.meta.url).pathname;
  const sites: string[] = [];
  for (const sub of ['interact', 'loop', 'state', 'prompt']) {
    for (const f of await readdir(join(root, sub))) {
      if (!f.endsWith('.ts')) continue;
      const src = await readFile(join(root, sub, f), 'utf8');
      if (/(?<!function )\bautoAnswer\(d\b/.test(src)) sites.push(`${sub}/${f}`);
    }
  }
  const loopCalls = sites.filter((s) => s.startsWith('loop/'));
  assert.deepEqual(
    sites.filter((s) => !s.startsWith('loop/')),
    ['interact/ask.ts'],
    `autoAnswer call sites = ${sites.join(', ')}`,
  );
  assert.ok(loopCalls.length === 0 || (loopCalls.length === 1 && loopCalls[0] === 'loop/supervision.ts'), `loop call sites ${loopCalls.join(', ')}`);
  // an analysis task never reaches the driver (Go: ../task imports no driver package)
  const engine = new URL('../../src/', import.meta.url).pathname;
  const entries = await readdir(engine);
  for (const dirName of entries.filter((e) => e === 'task')) {
    for (const f of await readdir(join(engine, dirName))) {
      const src = await readFile(join(engine, dirName, f), 'utf8');
      assert.ok(!src.includes('driver/'), `${f} imports the driver`);
    }
  }
});

test('autoAnswer writes nothing for a work item whose content cannot be read', { timeout: 10_000 }, async (t) => {
  const dir = await tempDir(t);
  const ask = await seedAutoAnswerCapsule(dir, 'fix', 1, base, true);
  await writeWorkItem(dir, '', { content: null });
  const clock = new FixedClock(rfc(Date.parse(base) + 60 * min));
  const { d } = await askEnv(t, dir, 150, { now: clock.now });
  assert.equal(await autoAnswer(d, ask), false, 'no trustworthy confirm_plan fact: no automatic reply');
});

test('TestProtectedStopLanesDeclare', { timeout: 20_000 }, async () => {
  // Go's first half loads a probe lane through the lane loader (pf-core workflow.load, B1's tests); the half that
  // keeps the shipped lanes' human stops human is here, through the driver's own workflow loader.
  const { loadWorkflow } = await import('../../src/driver/state/index.ts');
  const root = new URL('../../../../workflows/', import.meta.url).pathname;
  const want: Record<string, string[]> = {
    develop: ['publish', 'merge'],
    epic: ['publish', 'merge'],
    micro: ['publish', 'merge'],
  };
  for (const [lane, steps] of Object.entries(want)) {
    const wf = await loadWorkflow(root + lane);
    for (const step of steps) assert.ok(wf.protectedStop(step), `${lane} step ${step} does not declare protected_stop`);
  }
  // the integrate lane asks no one, so no step of it has a human stop to protect from the automatic reply
  const integrate = await loadWorkflow(root + 'integrate');
  for (const step of ['collect', 'repair', 'review', 'land', 'full-gate', 'close']) {
    assert.equal(integrate.protectedStop(step), false, `integrate step ${step} declares protected_stop, yet the lane asks no one`);
  }
});
