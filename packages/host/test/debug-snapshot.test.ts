import assert from 'node:assert/strict';
import { test } from 'node:test';
import { debugSessionRowsMax } from '@polyforge/contract';
import type { DebugSessionRow, DebugSnapshot } from '@polyforge/contract';
import { debugSnapshot } from '../src/debug-snapshot.ts';
import type { DebugSources } from '../src/debug-snapshot.ts';
const canary = 'CANARY-7f3a';
const limits = { max: 64, heartbeatMs: 15000, maxQueuedBytes: 4 * 1024 * 1024, maxTerminals: 8 };
const row = (id: string, change: Partial<DebugSessionRow> = {}): DebugSessionRow => ({
  id, harness: 'pi', kind: 'chat', runtime: 'none', runtimeSince: null, starts: 0, turn: 'idle', turnSince: null, abortRequested: false,
  queued: 0, tools: 0, awaitingInput: 0, background: 0, watchers: 0,
  busy: { dispatching: false, delivering: false, controlling: false, forking: false }, runtimeBusy: false, locked: false,
  journal: { head: 0, kept: 0, bytes: 0 }, lastEvent: null, lastExit: null, ...change,
});

const sources = (change: Partial<DebugSources> = {}): DebugSources => ({
  startedAt: 1_000,
  maintenance: () => false,
  holds: () => ({ writes: { count: 0, oldest: null }, harnesses: false, terminals: false, claudeAccount: false, agyAccount: false, github: false }),
  streams: () => ({ total: 0, others: 0, opened: 0, refused: 0, cut: 0, mine: [], watched: [] }),
  terminals: () => ({ running: 0, detached: 0 }),
  sessions: () => [],
  ...change,
});

test('a source that throws leaves its part empty; the rest is answered', { timeout: 10_000 }, () => {
  const fail = () => { throw new Error(canary); };
  const value = debugSnapshot(sources({ maintenance: fail, holds: fail, streams: fail, terminals: fail, sessions: fail }), 'token', undefined, limits);
  assert.equal(value.service.maintenance, false);
  assert.deepEqual(value.holds, sources().holds());
  assert.deepEqual({ ...value.streams, max: 0, heartbeatMs: 0, maxQueuedBytes: 0 },
    { max: 0, heartbeatMs: 0, maxQueuedBytes: 0, total: 0, others: 0, opened: 0, refused: 0, cut: 0, mine: [] });
  assert.deepEqual(value.terminals, { running: 0, detached: 0, max: 8 });
  assert.deepEqual(value.sessions, { rows: [], omitted: 0 });
  assert.ok(!JSON.stringify(value).includes(canary));
});

test(`the rows: the page's watched first, then busy ones, then by last event; at most ${debugSessionRowsMax}`, { timeout: 10_000 }, () => {
  const rows = [
    row('idle-old', { lastEvent: { type: 'agent_settled', at: 10 } }),
    row('idle-new', { lastEvent: { type: 'agent_settled', at: 20 } }),
    row('never'),
    row('running', { turn: 'running', turnSince: 5, lastEvent: { type: 'message_update', at: 1 } }),
    row('asking', { awaitingInput: 1 }),
    row('watched', { lastEvent: { type: 'agent_settled', at: 2 } }),
    ...Array.from({ length: 60 }, (_, i) => row(`filler-${i}`, { lastEvent: { type: 'agent_settled', at: 0 } })),
  ];
  const value = debugSnapshot(sources({
    streams: () => ({ total: 1, others: 0, opened: 1, refused: 0, cut: 0, mine: [], watched: ['watched'] }),
    sessions: () => rows,
  }), 'token', undefined, limits);
  assert.equal(value.sessions.rows.length, debugSessionRowsMax);
  assert.equal(value.sessions.omitted, rows.length - debugSessionRowsMax);
  assert.deepEqual(value.sessions.rows.slice(0, 5).map(item => item.id), ['watched', 'running', 'asking', 'idle-new', 'idle-old']);
  assert.ok(!value.sessions.rows.some(item => item.id === 'never'), 'the one without any event goes last, past the cut');
});

test('the answer stays within 64 KiB at the most streams and rows', { timeout: 10_000 }, () => {
  const mine = Array.from({ length: 64 }, (_, i) => ({ self: i === 0, openedAt: 1_764_900_000_000, lastWriteAt: 1_764_900_000_000,
    watches: 4, terminals: 4, queuedBytes: 4 * 1024 * 1024 }));
  const rows = Array.from({ length: 200 }, (_, i) => row(`${'s'.repeat(100)}-${i}`, {
    runtime: 'retiring', runtimeSince: 1_764_900_000_000, starts: 99, turn: 'running', turnSince: 1_764_900_000_000, queued: 99, tools: 99,
    awaitingInput: 9, background: 9, watchers: 9, journal: { head: 9_999_999, kept: 2000, bytes: 2 * 1024 * 1024 },
    lastEvent: { type: 'x'.repeat(40), at: 1_764_900_000_000 }, lastExit: { at: 1_764_900_000_000, killed: true },
  }));
  const input = sources({ streams: () => ({ total: 64, others: 0, opened: 1e9, refused: 1e9, cut: 1e9, mine, watched: [] }), sessions: () => rows });
  const started = performance.now();
  const value = debugSnapshot(input, 'token', undefined, limits);
  const elapsed = performance.now() - started;
  const size = Buffer.byteLength(JSON.stringify(value));
  assert.ok(size <= 64 * 1024, `${size} bytes`);
  t_log(`64 streams + 200 hosts: ${size} bytes, built in ${elapsed.toFixed(2)} ms`);
});

/** A measurement the run's record collects (stdout of the test run), never asserted: the machine is shared. */
function t_log(text: string) { process.stdout.write(`# debug-snapshot: ${text}\n`); }
