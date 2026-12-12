// dispatch_ended (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §2.1, §6 dev.31 ②): every dispatch end — a hand-off, a
// failure, a harness that never started, a cancellation — writes exactly one local dispatch_ended event with the
// step, outcome and cause, the candidate, start, end and wall, and the token usage the station sums from the
// dispatch's transcripts (cfg.dispatchUsage); a usage read that fails, or none wired, is recorded unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEventsFile } from '../../../session/src/observe/events.ts';
import type { UsageSummary } from '../../src/stepcall/index.ts';
import { run } from '../../src/driver/loop/driver.ts';
import { FailExitOther } from '../../src/driver/state/index.ts';
import { done, exitEntry, runEnv, spec, steppingClock, waitUntil, type Env } from './helpers.ts';

const T = { timeout: 20_000 };
const bg = (): AbortSignal => AbortSignal.timeout(15_000);

const usage = (input: number): UsageSummary => ({ input, cacheRead: 2, cacheWrite: 3, output: 4, contextPeak: 9, known: true, includesSubagents: false });
const ended = (env: Env): Record<string, unknown>[] => env.log.entries.filter((e) => e.kind === 'dispatch_ended').map((e) => e.body);

test('a completed dispatch: one dispatch_ended with its step, candidate, start, end, wall and the transcripts\' usage', T, async () => {
  const calls: [string, number][] = [];
  const env = await runEnv([spec('build')], (c) => {
    c.compose = async () => new Map([['build', ['claude:opus:high']]]);
    c.now = steppingClock('2026-12-05T08:00:00Z', 1_000);
    c.dispatchUsage = async (step, n) => {
      calls.push([step, n]);
      return usage(100);
    };
  });
  try {
    env.sp.script = [done()];
    await run(env.d, bg());
    const ev = ended(env);
    assert.equal(ev.length, 1, 'one dispatch, one dispatch_ended');
    const b = ev[0]!;
    assert.deepEqual(calls, [['build', 1]], 'the usage of this step\'s dispatch 1 was read');
    assert.equal(b.step, 'build');
    assert.equal(b.spawn_n, 1);
    assert.equal(b.outcome, 'result');
    assert.equal(b.harness, 'claude');
    assert.equal(b.model, 'opus');
    assert.equal(b.effort, 'high');
    assert.equal(b.candidate, 'claude:opus:high');
    assert.equal(b.round, 1);
    assert.ok(!('cause' in b), 'a completed dispatch names no cause');
    assert.match(String(b.started_at), /^2026-12-05T08:00:\d\dZ$/);
    assert.match(String(b.ended_at), /^2026-12-05T08:00:\d\dZ$/);
    assert.equal(b.duration_ms, Date.parse(String(b.ended_at)) - Date.parse(String(b.started_at)));
    assert.ok((b.duration_ms as number) > 0);
    assert.deepEqual(b.usage, { known: true, input: 100, cache_read: 2, cache_write: 3, output: 4, context_peak: 9, includes_subagents: false });
    // the event follows the dispatch, before the step's settle records it done
    const kinds = env.log.kinds();
    assert.ok(kinds.indexOf('step_started') < kinds.indexOf('dispatch_ended') && kinds.indexOf('dispatch_ended') < kinds.indexOf('step_done'), kinds.join(','));
  } finally {
    await env.cleanup();
  }
});

test('a failed dispatch and its retry: one dispatch_ended each, the failure naming its death cause and detail', T, async () => {
  const env = await runEnv([spec('s')], (c) => {
    c.dispatchUsage = async (_s, n) => usage(n * 10);
  });
  try {
    env.sp.script = [exitEntry(137, ''), done()];
    await run(env.d, bg());
    const ev = ended(env);
    assert.equal(ev.length, env.sp.spawns.length, 'one per dispatch');
    assert.deepEqual(
      ev.map((b) => [b.spawn_n, b.outcome, b.cause ?? '', (b.usage as { input?: number }).input]),
      [
        [1, 'exited_without_result', FailExitOther, 10],
        [2, 'result', '', 20],
      ],
    );
    assert.equal(ev[0]!.harness, 'pi', 'no list in effect: pi\'s default model, the harness named, no model');
    assert.ok(!('model' in ev[0]!) && !('candidate' in ev[0]!));
    assert.equal(typeof ev[0]!.detail, 'string');
  } finally {
    await env.cleanup();
  }
});

test('a harness that never started is a dispatch too: its dispatch_ended names the failure', T, async () => {
  const env = await runEnv([spec('s')], (c) => {
    c.dispatchUsage = async () => usage(0);
  });
  try {
    env.sp.script = [{ spawnErr: new Error('pi: exec format error') }, done()];
    await run(env.d, bg());
    const ev = ended(env);
    assert.equal(ev.length, 2);
    assert.equal(ev[0]!.outcome, 'exited_without_result');
    assert.ok(String(ev[0]!.cause ?? '') !== '', 'the classified cause');
    assert.equal(ev[1]!.outcome, 'result');
  } finally {
    await env.cleanup();
  }
});

test('usage unknown: a reading that fails, or no reading wired, is recorded known false — the event is still written', T, async () => {
  for (const [name, mod] of [
    ['rejects', (c: Parameters<NonNullable<Parameters<typeof runEnv>[1]>>[0]) => (c.dispatchUsage = async () => Promise.reject(new Error('transcript gone')))],
    ['none wired', () => undefined],
  ] as const) {
    const env = await runEnv([spec('s')], mod);
    try {
      env.sp.script = [done()];
      await run(env.d, bg());
      const ev = ended(env);
      assert.equal(ev.length, 1, name);
      assert.deepEqual(ev[0]!.usage, { known: false }, name);
    } finally {
      await env.cleanup();
    }
  }
});

test('a cancelled dispatch (pause, recovery relaunch): dispatch_ended names it, then the run ends', T, async () => {
  const env = await runEnv([spec('s')], (c) => {
    c.dispatchUsage = async () => usage(5);
  });
  try {
    env.sp.script = [{ hold: true }];
    const ac = new AbortController();
    const running = run(env.d, ac.signal).catch((e: unknown) => e);
    await waitUntil('dispatch 1', () => env.sp.spawns.length === 1);
    ac.abort(new Error('pause'));
    await running;
    const ev = ended(env);
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.outcome, 'exited_without_result');
    assert.equal(ev[0]!.detail, 'cancelled');
    assert.equal((ev[0]!.usage as { input: number }).input, 5, 'an interrupted dispatch\'s tokens are summed too');
  } finally {
    await env.cleanup();
  }
});

test('rollback: the events reader dev.30 ships (unchanged since) lists a dispatch_ended line like any other kind', T, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'de-roll-'));
  try {
    const path = join(dir, 'wi-wi_x.jsonl');
    await writeFile(
      path,
      '{"at":"2026-12-05T08:00:00Z","kind":"step_started","work_item":"wi_x","body":{"step":"s"},"seq":1}\n' +
        '{"at":"2026-12-05T08:00:09Z","kind":"dispatch_ended","work_item":"wi_x","body":{"spawn_n":1,"step":"s","outcome":"result","usage":{"known":false}},"seq":2}\n' +
        '{"at":"2026-12-05T08:00:10Z","kind":"step_done","work_item":"wi_x","body":{"step":"s"},"seq":3}\n',
    );
    const es = await readEventsFile(path);
    assert.deepEqual(es.map((e) => [e.seq, e.kind]), [[1, 'step_started'], [2, 'dispatch_ended'], [3, 'step_done']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
