// manager.ts: the manager's cases — the slots, the task lane's limit, the analysis prompt and stuck handling,
// the prohibited actions, the concise rule and the scratch sections. Not applicable:
// TestManagerWaitAnswersTheTerminalRecord, TestManagerWaitContextAndUnknownID (Wait's callers, the message analyzer
// and prompter, are cut — D2), TestW121TaskScratchReadOnlyNone (the read-only profile, E-4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { harnessFacts } from '@polyforge/contract';
import { candidateString, conciseRule, taskProhibitedActions } from '../../src/harness/index.ts';
import { ScratchDir, ScratchRawDir, ScratchTasksDir } from '@polyforge/workspace';
import {
  DefaultLimit, ErrClosed, ErrLimit, ErrNotFound, ErrNotRunning, ErrorCancelled, ErrorTransientCapped, Manager, RunFailure,
  Slots, StateCapped, StateCompleted, StateFailed, StateInterrupted, StateRunning, Store, StuckError, promptSummary, validID,
  type RunSpec, type Task,
} from '../../src/task/index.ts';
import { aborted, eventually, fakeRunner, newTestManager, scratchSection, sleep, tempDir, waitState } from './helpers.ts';

const opts = { timeout: 30_000 };

test('a task reserves and releases a station slot, respecting the shared limit', () => {
  const held = new Set<string>();
  const pool = new Slots({
    max: () => 1, setMax: () => {},
    tryAcquire: (_, key) => !held.size && !!held.add(key), release: (_, key) => { held.delete(key); },
  });
  assert.equal(pool.acquire(), true);
  assert.equal(held.size, 1);
  assert.equal(pool.acquire(), false);
  pool.release();
  assert.equal(held.size, 0);
});

test('TestManagerCompleted', opts, async (t) => {
  const { m, terms } = await newTestManager(t, fakeRunner(() => ({ report: 'all good', tokens: 7 })), ['pi:a/b']);
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  assert.ok(validID(tk.id));
  assert.equal(tk.state, StateRunning);
  const done = await waitState(m, tk.id, StateCompleted);
  assert.equal(done.report, 'all good');
  assert.equal(done.tokens_consumed, 7);
  await eventually(() => terms.length === 1, 'OnTerminal once');
});

test('TestManagerDropsFinishedTasksFromMemory', opts, async (t) => {
  const { m, terms } = await newTestManager(t, fakeRunner(() => ({ report: 'done', tokens: 1 })), ['pi:a/b']);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const tk = await m.spawn({ project: 'p', prompt: 'hi' });
    await waitState(m, tk.id, StateCompleted);
    ids.push(tk.id);
  }
  await eventually(() => terms.length === 4, 'four terminal notices');
  for (const id of ids) assert.equal((await m.show(id)).state, StateCompleted);
  assert.equal((await m.list()).length, ids.length);
  // the store is the only home of a finished task: with its file gone, show cannot find it
  await rm(join(m.cfg.store.dir(), ids[0] + '.json'));
  await assert.rejects(m.show(ids[0]!), ErrNotFound);
});

test('TestManagerRotationFailedAndCapped', opts, async (t) => {
  let calls = 0;
  const { m } = await newTestManager(t, fakeRunner(() => {
    calls++;
    return calls === 1 ? { tokens: 10, err: new Error('model unavailable') } : { report: 'second', tokens: 5 };
  }), ['pi:a/b', 'pi:c/d']);
  let done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi' })).id, StateCompleted);
  assert.equal(done.tokens_consumed, 15);
  assert.equal(done.report, 'second');

  const { m: m2 } = await newTestManager(t, fakeRunner(() => ({ err: new Error('boom') })), ['pi:a/b']);
  done = await waitState(m2, (await m2.spawn({ project: 'p', prompt: 'hi' })).id, StateFailed);
  assert.equal(done.error, 'pi:a/b: boom');

  const { m: m3 } = await newTestManager(t, fakeRunner(() => ({ report: 'partial', tokens: 100, tokenCapped: true })), ['pi:a/b']);
  done = await waitState(m3, (await m3.spawn({ project: 'p', prompt: 'hi', max_tokens: 100 })).id, StateCapped);
  assert.equal(done.truncated, true);
  assert.equal(done.report, 'partial');
});

test('a running task answers its wall time so far in show and list', opts, async (t) => {
  let clock = Date.UTC(2026, 11, 5, 1, 0, 0);
  let release = () => {};
  const block = new Promise<void>((r) => (release = r));
  const { m } = await newTestManager(t, fakeRunner(async (signal) => {
    await Promise.race([block, aborted(signal)]); // a failed assertion closes the manager: the run ends with it
    return { report: 'done', tokens: 1 };
  }), ['pi:a/b'], { now: () => new Date(clock) });
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  clock += 95_250; // 1m35.25s later
  const shown = await m.show(tk.id);
  assert.equal(shown.state, StateRunning);
  assert.equal(shown.wall_consumed_ns, 95_250_000_000);
  assert.equal((await m.list()).find((x) => x.id === tk.id)?.wall_consumed_ns, 95_250_000_000);
  // the stored record of a running task is not rewritten by a read
  const stored = JSON.parse(await import('node:fs/promises').then((f) => f.readFile(join(m.cfg.store.dir(), tk.id + '.json'), 'utf8'))) as Task;
  assert.equal(stored.wall_consumed_ns, 0);
  clock += 4_750;
  release();
  const done = await waitState(m, tk.id, StateCompleted);
  assert.equal(done.wall_consumed_ns, 100_000_000_000);
});

test('TestManagerWallCapCancelAndLimit', opts, async (t) => {
  let release = () => {};
  const block = new Promise<void>((r) => (release = r));
  t.after(() => release());
  const { m } = await newTestManager(t, fakeRunner(async (signal) => {
    await Promise.race([aborted(signal), block]);
    return { report: 'so far' };
  }), ['pi:a/b']);
  const a = await m.spawn({ project: 'p', prompt: '1', max_duration_ns: 300e6 });
  const b = await m.spawn({ project: 'p', prompt: '2' });
  await assert.rejects(m.spawn({ project: 'p', prompt: '3' }), ErrLimit);
  const capped = await waitState(m, a.id, StateCapped);
  assert.equal(capped.truncated, true);
  assert.equal(capped.report, 'so far');
  await m.cancel(b.id);
  const cancelled = await waitState(m, b.id, StateInterrupted);
  assert.equal(cancelled.error, ErrorCancelled);
  await assert.rejects(m.cancel(b.id), ErrNotRunning);
  await assert.rejects(m.cancel('task_00000000000000ff'), ErrNotFound);
  assert.deepEqual(await m.summarize(), { running: 0, limit: 2, completed: 0, capped: 1, failed: 0, interrupted: 1 });
});

test('TestManagerBudgetRefusalsAndResolve', opts, async (t) => {
  let cands: () => Promise<string[]> = async () => ['pi:a/b'];
  const { m } = await newTestManager(t, fakeRunner(() => ({})), [], { resolve: () => cands() });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'x', max_duration_ns: 2 * 3600e9 }), { message: '--max-duration 2h0m0s is above the 60m ceiling' });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'x', max_tokens: 2_000_000 }), { message: '--max-tokens 2000000 is above the 1000000 ceiling' });
  await assert.rejects(m.spawn({ project: ' ', prompt: 'x' }), { message: 'task spawn: --project is required' });
  await assert.rejects(m.spawn({ project: 'p', prompt: '\n' }), { message: 'task spawn: a prompt is required' });
  cands = async () => {
    throw new Error('steps.p.task.models missing');
  };
  await assert.rejects(m.spawn({ project: 'p', prompt: 'x' }), /steps\.p\.task\.models/);
  cands = async () => ['nonsense'];
  await assert.rejects(m.spawn({ project: 'p', prompt: 'x' }), /needs a harness prefix/);
  assert.deepEqual(await m.list(), []);
});

test('a task spawn refuses ACP and Antigravity candidates because neither supports tasks', opts, async (t) => {
  let cands = ['acp:m'];
  let ran = false;
  const { m } = await newTestManager(t, fakeRunner(() => { ran = true; return {}; }), [], { resolve: async () => cands });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'x' }),
    /task spawn refused: candidate acp:m: task does not support acp: ACP session decoding is not reused for tasks/);
  for (const cand of ['agy:m', 'antigravity:m']) {
    cands = [cand];
    await assert.rejects(m.spawn({ project: 'p', prompt: 'x' }), /Antigravity does not support task|needs a harness prefix|unknown harness/i);
  }
  assert.equal(ran, false);
  cands = ['antigravity:m', 'pi:a/b'];
  const seen: string[] = [];
  const { m: mixed } = await newTestManager(t, fakeRunner((_signal, spec) => { seen.push(spec.candidate.model); return { report: 'ok', tokens: 2 }; }),
    [], { resolve: async () => cands });
  await waitState(mixed, (await mixed.spawn({ project: 'p', prompt: 'x' })).id, StateCompleted);
  assert.deepEqual(seen, ['a/b']);
});

test('TestManagerRecoverMarksInterrupted', opts, async (t) => {
  const { m, terms } = await newTestManager(t, fakeRunner(() => ({})), ['pi:a/b']);
  const running: Task = {
    id: 'task_00000000000000aa', spec: { project: 'p', max_duration_ns: 0, max_tokens: 0 }, state: StateRunning,
    created_at: new Date().toISOString(), wall_consumed_ns: 0, tokens_consumed: 0,
  };
  await m.cfg.store.save(running);
  await m.cfg.store.save({ ...running, id: 'task_00000000000000ab', state: StateCompleted });
  await m.recover();
  const got = await m.show(running.id);
  assert.equal(got.state, StateInterrupted);
  assert.equal(got.error, 'the daemon restarted while the task ran');
  assert.equal(terms.length, 1);
  assert.equal((await m.show('task_00000000000000ab')).state, StateCompleted);
});

test('TestTaskContextLifecycle', opts, async (t) => {
  let release = () => {};
  const block = new Promise<void>((r) => (release = r));
  let second = () => {};
  const secondStarted = new Promise<void>((r) => (second = r));
  const { m } = await newTestManager(t, fakeRunner(async (signal, s) => {
    if (s.candidate.model === 'a/one') {
      s.onContext?.({ tokens: 4300, model: 'openai/m1', as_of: '2026-11-22T10:00:00Z' });
      await block;
      return { tokens: 3, err: new Error('first candidate failed') };
    }
    second();
    await aborted(signal);
    return { report: '{"context":{"tokens":1}} secret', tokens: 1 };
  }), ['pi:a/one', 'pi:a/two']);
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  let live: Task | undefined;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    live = await m.show(tk.id);
    if (live.context) break;
    await sleep(5);
  }
  assert.deepEqual(live?.context, { tokens: 4300, model: 'openai/m1', as_of: '2026-11-22T10:00:00Z' });
  const listed = await m.list();
  assert.equal(listed.length, 1);
  assert.ok(listed[0]!.context);
  release();
  await secondStarted;
  assert.equal((await m.show(tk.id)).context ?? null, null);
  await m.cancel(tk.id);
  const done = await waitState(m, tk.id, StateInterrupted);
  assert.equal(done.context ?? null, null);
  // the stored record never carries it
  assert.ok(!(await import('node:fs/promises').then((f) => f.readFile(join(m.cfg.store.dir(), tk.id + '.json'), 'utf8'))).includes('"context"'));

  const { m: m2 } = await newTestManager(t, fakeRunner(() => ({ report: 'done', tokens: 1 })), ['pi:a/one']);
  const got = await waitState(m2, (await m2.spawn({ project: 'p', prompt: 'hi' })).id, StateCompleted);
  assert.equal(got.context ?? null, null);

  const stale: Task = {
    id: 'task_0123456789abcdea', spec: { project: '', max_duration_ns: 0, max_tokens: 0 }, state: StateRunning,
    created_at: new Date().toISOString(), wall_consumed_ns: 0, tokens_consumed: 0, context: { tokens: 99, model: 'm' },
  };
  await m.cfg.store.save(stale);
  await m.recover();
  const recovered = await m.show(stale.id);
  assert.equal(recovered.state, StateInterrupted);
  assert.equal(recovered.context ?? null, null);
});

test('TestSlotsBoundIsShared', opts, () => {
  const s = new Slots();
  for (let i = 0; i < DefaultLimit; i++) assert.ok(s.acquire(), `slot ${i}`);
  assert.equal(s.acquire(), false);
  s.release();
  assert.equal(s.running(), DefaultLimit - 1);
  assert.ok(s.acquire());
});

test('TestSpawnAdmitAndDone', opts, async (t) => {
  let admitted = 0;
  let done = 0;
  let admitErr: Error | null = new Error('ceiling taken');
  const { m } = await newTestManager(t, fakeRunner(() => ({ report: 'ok', tokens: 1 })), ['pi:a/b'], {
    admit: () => {
      if (admitErr) throw admitErr;
      admitted++;
    },
    done: () => {
      done++;
    },
  });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'hi' }), { message: 'ceiling taken' });
  assert.deepEqual([admitted, done], [0, 0]);
  admitErr = null;
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  await waitState(m, tk.id, StateCompleted);
  await eventually(() => admitted === 1 && done === 1, `admitted ${admitted}, done ${done}`);
});

test('TestW74SlotsAdjustableBound', opts, () => {
  const s = new Slots();
  assert.equal(s.max(), DefaultLimit);
  s.setMax(3);
  assert.equal(s.max(), 3);
  for (let i = 0; i < 3; i++) assert.ok(s.acquire());
  assert.equal(s.acquire(), false);
  s.setMax(2);
  assert.equal(s.running(), 3);
  assert.equal(s.max(), 2);
  assert.equal(s.acquire(), false);
  s.release();
  assert.equal(s.acquire(), false);
  s.release();
  assert.ok(s.acquire());
  s.setMax(0);
  assert.equal(s.max(), DefaultLimit);
  s.setMax(-4);
  assert.equal(s.max(), DefaultLimit);
});

async function w74Manager(t: { after: (fn: () => unknown) => void }, slots: Slots | null): Promise<Manager> {
  const blockRunner = fakeRunner(async (signal) => {
    await aborted(signal);
    return {};
  });
  return (await newTestManager(t, blockRunner, ['pi:a/b'], { slots })).m;
}

test('TestW74ManagerSharedBoundAndRefusal', opts, async (t) => {
  const s = new Slots();
  const a = await w74Manager(t, s);
  const b = await w74Manager(t, s);
  await a.spawn({ project: 'p', prompt: '1' });
  const second = await b.spawn({ project: 'p', prompt: '2' });
  let err = await a.spawn({ project: 'p', prompt: '3' }).then(() => null, (e: Error) => e);
  assert.ok(err instanceof ErrLimit, String(err));
  for (const want of [`${DefaultLimit} tasks already running`, `the limit is ${DefaultLimit}`, 'max_concurrent_tasks', 'nothing is queued']) {
    assert.ok(err.message.includes(want), err.message);
  }
  s.setMax(3);
  const third = await b.spawn({ project: 'p', prompt: '3' });
  s.setMax(2);
  err = await a.spawn({ project: 'p', prompt: '4' }).then(() => null, (e: Error) => e);
  assert.ok(err instanceof ErrLimit);
  for (const want of ['3 tasks already running', `the limit is ${DefaultLimit}`]) assert.ok(err.message.includes(want), err.message);
  await b.cancel(third.id);
  await waitState(b, third.id, StateInterrupted);
  await assert.rejects(a.spawn({ project: 'p', prompt: '4' }), ErrLimit);
  await b.cancel(second.id);
  await waitState(b, second.id, StateInterrupted);
  await a.spawn({ project: 'p', prompt: '4' });
});

test('TestW74ManagerOwnCheckReadsTheBound', opts, async (t) => {
  const m = await w74Manager(t, null);
  await m.spawn({ project: 'p', prompt: '1' });
  await m.spawn({ project: 'p', prompt: '2' });
  const err = await m.spawn({ project: 'p', prompt: '3' }).then(() => null, (e: Error) => e);
  assert.ok(err instanceof ErrLimit);
  assert.equal(err.message, 'task spawn refused: 2 tasks already running (the limit is 2, max_concurrent_tasks on this Host): nothing is queued');
  assert.equal((await m.summarize()).limit, DefaultLimit);
});

test('TestW74SummarizeCarriesLiveBound', opts, async (t) => {
  const s = new Slots();
  s.setMax(5);
  const m = await w74Manager(t, s);
  assert.equal((await m.summarize()).limit, 5);
  s.setMax(0);
  assert.equal((await m.summarize()).limit, DefaultLimit);
});

test('TestW72PromptRebuiltPerCandidate', opts, async (t) => {
  const prompts: string[] = [];
  let calls = 0;
  let reads = 0;
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    calls++;
    prompts.push(spec.prompt);
    return calls === 1 ? { tokens: 1, err: new StuckError('harness_silent', 'the first candidate went silent') } : { report: 'continued', tokens: 1 };
  }), ['pi:a/one', 'pi:b/two'], {
    promptFor: async (tk) => {
      reads++;
      assert.equal(tk.spec.analysis_of, 'wi_72analysis');
      return `# 分析任务（第 ${reads} 次重读）\n已写进 ## 分析 的部分：草稿 v${reads}`;
    },
  });
  const tk = await m.spawn({ project: 'p', prompt: 'the filed prompt', analysis_of: 'wi_72analysis' });
  const done = await waitState(m, tk.id, StateCompleted);
  assert.equal(done.spec.analysis_of, 'wi_72analysis');
  assert.equal(calls, 2);
  assert.equal(reads, 2);
  assert.ok(prompts[0]!.includes('草稿 v1') && prompts[1]!.includes('草稿 v2'));
  assert.ok(!prompts[0]!.includes('the filed prompt') && !prompts[1]!.includes('the filed prompt'));
});

test('TestW72PromptWithoutHookUnchanged', opts, async (t) => {
  const got: string[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    got.push(spec.prompt);
    return { report: 'done', tokens: 1 };
  }), ['pi:a/one']);
  await waitState(m, (await m.spawn({ project: 'p', prompt: 'the filed prompt' })).id, StateCompleted);
  assert.equal(got.length, 1);
  for (const s of ['# Prohibited actions', '# Task', 'the filed prompt']) assert.ok(got[0]!.includes(s), s);
});

test('TestW72ManagerRotatesCandidateOnStuck', opts, async (t) => {
  const specs: RunSpec[] = [];
  const { m, terms } = await newTestManager(t, fakeRunner((_s, spec) => {
    specs.push(spec);
    return specs.length === 1
      ? { tokens: 3, err: new StuckError('harness_silent', 'no work-class signal within 300ms of dispatch') }
      : { report: 'done on the second', tokens: 5 };
  }), ['pi:a/one', 'pi:b/two']);
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi' })).id, StateCompleted);
  assert.equal(done.report, 'done on the second');
  assert.deepEqual(done.attempts, [{ candidate: 'pi:a/one', cause: 'harness_silent', evidence: 'no work-class signal within 300ms of dispatch' }]);
  assert.equal(specs.length, 2);
  assert.equal(candidateString(specs[1]!.candidate), 'pi:b/two');
  // the token claims: the attempt ordinal is the spawn number, the served work item is "" for an ordinary task
  assert.deepEqual(specs.map((s) => [s.attempt, s.workItem, s.taskID]), [[1, '', done.id], [2, '', done.id]]);
  assert.equal(done.tokens_consumed, 8);
  await eventually(() => terms.length === 1, 'one terminal notice');
});

test('a stuck last candidate fails the task naming the cause (Go lastErr)', opts, async (t) => {
  const { m } = await newTestManager(t, fakeRunner(() => ({ tokens: 2, err: new StuckError('tool_hung', 'bash ran 30m') })), ['pi:a/one']);
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi' })).id, StateFailed);
  assert.equal(done.error, 'pi:a/one judged stuck (tool_hung): bash ran 30m');
  assert.equal(done.attempts?.length, 1);
});

test('TestW440TaskRunCarriesTheProhibitedActions', opts, async (t) => {
  const seen: RunSpec[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    seen.push(spec);
    return seen.length === 1 ? { tokens: 1, err: new Error('candidate down') } : { report: 'done', tokens: 1 };
  }), ['pi:a/b', 'pi:c/d']);
  const prompt = 'Summarize the open questions.\nKeep it short.';
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt })).id, StateCompleted);
  assert.equal(seen.length, 2);
  for (const s of seen) {
    const list = taskProhibitedActions(s.workDir);
    assert.ok(s.prompt.startsWith(list));
    assert.equal(s.prompt.split('# Prohibited actions').length - 1, 1);
    assert.ok(s.prompt.endsWith('\n# Task\n\n' + prompt + scratchSection(s.scratchTaskDir, s.scratchRawDir)), s.prompt);
    assert.equal(s.prompt.split('# Scratch').length - 1, 1);
  }
  assert.equal(done.spec.prompt, prompt);
  assert.equal(promptSummary(done.spec.prompt!), 'Summarize the open questions.');
});

test('TestW440TaskProhibitedActionsIsTheOneSection', opts, () => {
  const dir = '/ws/demo';
  const taskOpener = 'Unless your task explicitly requires it, never:';
  const task = taskProhibitedActions(dir);
  assert.equal(task.split(taskOpener).length - 1, 1);
  assert.ok(!task.includes('this prompt'));
  assert.ok(task.includes(dir));
  assert.ok(Buffer.byteLength(task) <= 1024);
});

async function pf101SeenSpec(t: { after: (fn: () => unknown) => void }, prompt: string): Promise<RunSpec> {
  const got: RunSpec[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    got.push(spec);
    return { report: 'done', tokens: 1 };
  }), ['pi:a/b']);
  await waitState(m, (await m.spawn({ project: 'p', prompt })).id, StateCompleted);
  assert.equal(got.length, 1);
  return got[0]!;
}

function pf101AssertRulePosition(p: string): void {
  const rule = conciseRule();
  assert.equal(p.split(rule).length - 1, 1);
  const prohibited = p.indexOf('# Prohibited actions');
  const body = p.indexOf('\n# Task\n\n');
  const at = p.indexOf(rule);
  assert.ok(prohibited >= 0 && body >= 0 && at >= 0);
  assert.ok(at > prohibited && at < body);
}

test('TestPF101TaskPromptCarriesConciseRuleOnce', opts, async (t) => {
  const prompt = 'Summarize the open questions.\nKeep it short.';
  const spec = await pf101SeenSpec(t, prompt);
  pf101AssertRulePosition(spec.prompt);
  assert.ok(spec.prompt.endsWith('\n# Task\n\n' + prompt + scratchSection(spec.scratchTaskDir, spec.scratchRawDir)));
});

test('TestPF101MessageAnalysisKeepsJSONContract', opts, async (t) => {
  const prompt = 'Analyze message msg_8\n\nYou are analyzing one user-to-user message for its recipient.\n\nAnswer with exactly one JSON object and nothing else:\n{"type": "..."}\n';
  const p = (await pf101SeenSpec(t, prompt)).prompt;
  pf101AssertRulePosition(p);
  assert.ok(p.includes('Answer with exactly one JSON object and nothing else'));
});

test('TestPF101ProhibitedListUntouched', opts, async (t) => {
  const spec = await pf101SeenSpec(t, 'the body');
  const list = taskProhibitedActions(spec.workDir);
  assert.ok(spec.prompt.startsWith(list + '\n'));
  assert.equal(spec.prompt.split('# Prohibited actions').length - 1, 1);
  assert.ok(Buffer.byteLength(list) <= 1024);
});

test('TestW121TaskScratchDirs', opts, async (t) => {
  const ws = await tempDir(t);
  const specs: RunSpec[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    specs.push(spec);
    return { report: 'done', tokens: 1 };
  }), ['pi:a/one'], { workDir: async () => ws });
  const tk = await m.spawn({ project: 'p', prompt: 'the filed prompt' });
  const done = await waitState(m, tk.id, StateCompleted);
  assert.equal(specs.length, 1);
  const spec = specs[0]!;
  const taskDir = join(ws, ScratchDir, ScratchTasksDir, tk.id);
  assert.equal(spec.scratchTaskDir, taskDir);
  assert.ok((await stat(taskDir)).isDirectory());
  const raw = await readdir(join(ws, ScratchDir, ScratchRawDir));
  assert.equal(raw.length, 1);
  assert.match(raw[0]!, new RegExp(`^\\d{4}-\\d{2}-\\d{2}-\\d{6}-${tk.id}-[0-9a-f]+$`));
  const rawDir = join(ws, ScratchDir, ScratchRawDir, raw[0]!);
  assert.equal(spec.scratchRawDir, rawDir);
  assert.ok(spec.prompt.startsWith(taskProhibitedActions(ws)));
  assert.ok(spec.prompt.endsWith(scratchSection(taskDir, rawDir)));
  assert.equal(done.spec.prompt, 'the filed prompt');
});

test('TestW121TaskScratchPromptForPath', opts, async (t) => {
  const ws = await tempDir(t);
  const specs: RunSpec[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    specs.push(spec);
    return { report: 'done', tokens: 1 };
  }), ['pi:a/one'], { workDir: async () => ws, promptFor: async () => '# 分析任务\nthe re-read answer' });
  const tk = await m.spawn({ project: 'p', prompt: 'the filed prompt', analysis_of: 'wi_121' });
  await waitState(m, tk.id, StateCompleted);
  const p = specs[0]!.prompt;
  assert.ok(p.startsWith('# 分析任务\nthe re-read answer'));
  assert.ok(p.endsWith(scratchSection(join(ws, ScratchDir, ScratchTasksDir, tk.id), specs[0]!.scratchRawDir)));
  assert.equal(specs[0]!.workItem, 'wi_121');
});

test('TestW121TaskScratchRefusal', opts, async (t) => {
  const ws = await tempDir(t);
  await writeFile(join(ws, ScratchDir), 'a file');
  let runs = 0;
  let done = 0;
  const slots = new Slots();
  const { m } = await newTestManager(t, fakeRunner(() => {
    runs++;
    return {};
  }), ['pi:a/one'], { workDir: async () => ws, done: () => void done++, slots });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'hi' }), /scratch/);
  assert.equal(runs, 0);
  assert.equal(done, 1, 'the admission is returned');
  assert.deepEqual(await m.list(), []);
  assert.equal(slots.running(), 0, 'the slot is returned');
});

test('close() refuses every later spawn, interrupts the running ones and waits for their terminal writes', opts, async (t) => {
  let terminalWrites = 0;
  const { m } = await newTestManager(t, fakeRunner(async (signal) => {
    await aborted(signal);
    return { report: 'so far' };
  }), ['pi:a/b'], {
    onTerminal: async () => {
      await sleep(20); // the analysis comment and re-queue take time; close() must wait for them
      terminalWrites++;
    },
  });
  const tk = await m.spawn({ project: 'p', prompt: 'hi' });
  const closing = m.close();
  await assert.rejects(m.spawn({ project: 'p', prompt: 'late' }), ErrClosed);
  await closing;
  assert.equal(terminalWrites, 1);
  const done = await m.show(tk.id);
  assert.equal(done.state, StateInterrupted);
  assert.equal(done.error, 'the daemon stopped while the task ran');
  await assert.rejects(m.spawn({ project: 'p', prompt: 'later' }), ErrClosed);
  await m.close(); // idempotent
});

test('close() racing spawn 100 times — no task after close, no write after it resolves', { timeout: 120_000 }, async (t) => {
  let startedTotal = 0;
  let refusedEarly = 0;
  for (let i = 0; i < 100; i++) {
    const data = await tempDir(t, 'E8-w72-');
    const ws = await tempDir(t, 'E8-w72ws-');
    let writesAfterClose = 0;
    let closed = false;
    let terminals = 0;
    let doneCalls = 0;
    let admits = 0;
    const store = new Store(data);
    const save = store.save.bind(store);
    store.save = async (tk: Task) => {
      if (closed) writesAfterClose++;
      return save(tk);
    };
    const m = new Manager({
      store,
      runner: fakeRunner(async (signal) => {
        await Promise.race([aborted(signal), sleep(i % 3)]);
        return { report: 'r', tokens: 1 };
      }),
      resolve: async () => {
        await sleep(i % 4);
        return ['pi:a/b'];
      },
      workDir: async () => ws,
      admit: async () => {
        await sleep(i % 2);
        admits++;
      },
      done: () => void doneCalls++,
      onTerminal: async () => {
        await sleep(i % 3);
        if (closed) writesAfterClose++;
        terminals++;
      },
      slots: (() => {
        const s = new Slots();
        s.setMax(1000);
        return s;
      })(),
    });
    const early = Promise.allSettled(Array.from({ length: 3 }, () => m.spawn({ project: 'p', prompt: 'x' })));
    await sleep(i % 5);
    const closing = m.close();
    const late = Promise.allSettled(Array.from({ length: 3 }, () => m.spawn({ project: 'p', prompt: 'x' })));
    await closing;
    closed = true;
    const settled = [...await early, ...await late];
    for (const r of settled.slice(3)) assert.ok(r.status === 'rejected' && r.reason instanceof ErrClosed, `run ${i}: a spawn after close`);
    for (const r of settled.slice(0, 3)) {
      if (r.status === 'rejected') assert.ok(r.reason instanceof ErrClosed, `run ${i}: ${String(r.reason)}`);
    }
    const started = settled.slice(0, 3).filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<Task>).value);
    startedTotal += started.length;
    refusedEarly += 3 - started.length;
    // every started task is terminal on disk and was reported before close() resolved; every admission came back
    assert.equal(terminals, started.length, `run ${i}`);
    assert.equal(doneCalls, admits, `run ${i}`);
    for (const tk of started) assert.ok((await store.load(tk.id))!.state !== StateRunning, `run ${i}: ${tk.id}`);
    const before = (await store.list()).length;
    assert.equal(before, started.length, `run ${i}`);
    await sleep(10);
    assert.equal((await store.list()).length, before, `run ${i}: a record appeared after close`);
    assert.equal(writesAfterClose, 0, `run ${i}: a write after close() resolved`);
  }
  // the race is real: some spawns issued before close() started (and were interrupted), some were refused
  assert.ok(startedTotal > 0 && refusedEarly > 0, `started ${startedTotal}, refused before commit ${refusedEarly}`);
});

// A task walks its candidates by the step's rule — a
// transient failure retries the same candidate after the backoff and the third in a row moves on; a model-class
// failure (and every other one) moves on at once; the last candidate keeps backing off until the wall budget ends.
const transient = (cause = 'upstream_transient') => new RunFailure('pi failed: exit status 1: 503 Service Temporarily Unavailable', cause);

test('a transient failure retries the same candidate twice, the third in a row moves on', opts, async (t) => {
  const ran: string[] = [];
  const waits: number[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    ran.push(candidateString(spec.candidate));
    return spec.candidate.model === 'p/glm' ? { err: transient(ran.length === 2 ? 'rate_limited' : 'upstream_transient') } : { report: 'ok', tokens: 3 };
  }), ['pi:p/glm', 'pi:p/gpt'], { sleep: async (ms) => void waits.push(ms) });
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi' })).id, StateCompleted);
  assert.deepEqual(ran, ['pi:p/glm', 'pi:p/glm', 'pi:p/glm', 'pi:p/gpt']);
  assert.deepEqual(waits, [1_000, 2_000], 'the backoff ladder before the switch; none after the third');
  assert.equal(done.report, 'ok');
  assert.deepEqual(done.attempts?.map((a) => [a.candidate, a.cause]), [
    ['pi:p/glm', 'upstream_transient'], ['pi:p/glm', 'rate_limited'], ['pi:p/glm', 'upstream_transient'],
  ]);
});

test('a model-class or unclassified failure moves on at once, no wait', opts, async (t) => {
  const ran: string[] = [];
  const waits: number[] = [];
  const { m } = await newTestManager(t, fakeRunner((_s, spec) => {
    ran.push(candidateString(spec.candidate));
    if (spec.candidate.model === 'p/a') return { err: new RunFailure('pi failed: unknown model p/a', 'exit_model_class') };
    if (spec.candidate.model === 'p/b') return { err: new Error('boom') };
    return { report: 'ok', tokens: 1 };
  }), ['pi:p/a', 'pi:p/b', 'pi:p/c'], { sleep: async (ms) => void waits.push(ms) });
  await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi' })).id, StateCompleted);
  assert.deepEqual(ran, ['pi:p/a', 'pi:p/b', 'pi:p/c']);
  assert.deepEqual(waits, []);
});

test('the last candidate keeps backing off on transient failures until the wall budget ends, capped as such', opts, async (t) => {
  const waits: number[] = [];
  let runs = 0;
  const { m } = await newTestManager(t, fakeRunner(() => {
    runs++;
    return { err: transient() };
  }), ['pi:p/glm'], {
    sleep: (ms, signal) => {
      waits.push(ms);
      return new Promise<void>((r) => {
        const tm = setTimeout(r, 20);
        signal.addEventListener('abort', () => (clearTimeout(tm), r()), { once: true });
      });
    },
  });
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi', max_duration_ns: 400e6 })).id, StateCapped);
  assert.ok(runs >= 4, `the one candidate retried past the switch streak: ${runs} runs`);
  assert.deepEqual(waits.slice(0, 4), [1_000, 2_000, 4_000, 8_000], 'the ladder keeps climbing on the last candidate');
  assert.equal(done.error, ErrorTransientCapped);
  assert.equal(done.truncated, true);
  assert.ok((done.attempts ?? []).every((a) => a.cause === 'upstream_transient'));
});

test('a wall cap with any non-transient outcome, or one reached while a model answered, is a plain cap', opts, async (t) => {
  // the switched candidate answers (tokens flow) when the budget ends: real work, not a transient outage
  const { m } = await newTestManager(t, fakeRunner(async (signal, spec, progress) => {
    if (spec.candidate.model === 'p/glm') return { err: transient() };
    progress?.(5);
    await aborted(signal);
    return { report: 'partial', tokens: 5 };
  }), ['pi:p/glm', 'pi:p/gpt'], { sleep: async () => {} });
  const done = await waitState(m, (await m.spawn({ project: 'p', prompt: 'hi', max_duration_ns: 300e6 })).id, StateCapped);
  assert.equal(done.error ?? '', '');
  // a stuck verdict among the attempts makes the cap no transient one either
  let n = 0;
  const { m: m2 } = await newTestManager(t, fakeRunner(async (signal) => {
    n++;
    if (n === 1) return { err: new StuckError('model_hung', 'no token for 5m') };
    await aborted(signal);
    return {};
  }), ['pi:p/a', 'pi:p/b'], { sleep: async () => {} });
  const done2 = await waitState(m2, (await m2.spawn({ project: 'p', prompt: 'hi', max_duration_ns: 300e6 })).id, StateCapped);
  assert.equal(done2.error ?? '', '');
});

test('a task refuses a candidate whose harness facts deny task use', opts, async (t) => {
  const facts = {
    ...harnessFacts,
    pi: { ...harnessFacts.pi, uses: { ...harnessFacts.pi.uses, task: false } },
  };
  const { m, terms } = await newTestManager(t, fakeRunner(() => ({ report: 'must not run', tokens: 1 })), ['pi:a/b'], { facts });
  await assert.rejects(m.spawn({ project: 'p', prompt: 'hi' }), /does not support task/);
  assert.equal(terms.length, 0);
});
