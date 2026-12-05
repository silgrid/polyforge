// xval.test.ts — Go ↔ TS cross-implementation test of the parse half (polyforge#286 dev.29 HX1).
//
// conformance/go/hx1xval ran the frozen Go supervise.NewClaude / NewPi / ClaudeCanonicalError and
// task.NewStreamParser over the same calls the TS ports answer; its answers are frozen in
// conformance/tables/hx1-parse-vectors.json (recorded before the Go pf was deleted). The corpus: the recorded harness
// streams (dev.28's Go supervise and task testdata under conformance/corpus/dev28/go-testdata; pi-web's claude
// recordings and transcripts and the workstation adapter fixtures as they stood then, frozen in the table), the JSON
// records written inline in the Go supervise and task tests (frozen in the table), hand-picked edge lines, and seeded
// mutations of all of them (fields retyped, nulled, removed; types swapped; parent ids added; texts grown across the
// 400 and 8 KiB byte bounds; lines truncated, BOM-prefixed, re-spaced). Each stream goes through both translators and
// both usage parsers, signal by signal and line by line; each test's calls must hash to the recorded ones.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { claudeCanonicalError, newClaude, newPi, newStreamParser, supportsUsage } from '@polyforge/harness/parse';
import type { ExitInfo, OutputKind, Sink } from '@polyforge/pf-engine/supervise';
import { repoRoot } from './helpers.ts';

const opts = { timeout: 300_000 };

type Call = { op: string; harness?: string; lines?: string[]; category?: string; status?: number; terminal?: string; message?: string };
type Answer = { lines?: string[][]; exit?: string[]; tokens?: number[]; texts?: string[]; out: string; on: boolean };

/** The frozen table: the streams the repository no longer holds as they stood, and Go's answers per test. */
interface Table {
  streams: Record<string, string[]>;
  go_test_inline: string[];
  answers: Record<string, { calls: number; calls_sha256: string; answers_gz: string }>;
}
const table = JSON.parse(readFileSync(`${repoRoot}conformance/tables/hx1-parse-vectors.json`, 'utf8')) as Table;

/** Go's answers to one test's calls: the calls must be the recorded ones (their JSON's sha256). */
function goAnswers(which: string, calls: Call[]): Answer[] {
  const t = table.answers[which]!;
  assert.equal(calls.length, t.calls, `${which}: the number of calls`);
  assert.equal(createHash('sha256').update(JSON.stringify(calls)).digest('hex'), t.calls_sha256, `${which}: the calls are not the ones Go answered`);
  return JSON.parse(gunzipSync(Buffer.from(t.answers_gz, 'base64')).toString('utf8')) as Answer[];
}

/** hx1xval's sink: recSink's vocabulary with the tool ids and the whole exit info. */
class IdSink implements Sink {
  log: string[] = [];
  alive(): void { this.log.push('alive'); }
  noise(): void { this.log.push('noise'); }
  waitingModel(): void { this.log.push('waiting'); }
  modelOutput(kind: OutputKind): void { this.log.push(`output:${kind}`); }
  toolStart(id: string, name: string, args: string): void { this.log.push(`tool_start:${id}:${name}:${args}`); }
  toolEnd(id: string, name: string): void { this.log.push(`tool_end:${id}:${name}`); }
  toolActive(id: string): void { this.log.push(`tool_active:${id}`); }
  turnEnded(ok: boolean, errText: string): void { this.log.push(`turn_end:${ok}:${errText}`); }
  errorSeen(text: string): void { this.log.push(`error:${text}`); }
  processExit(info: ExitInfo): void { this.log.push(`exit:${info.code}:${info.signal ?? ''}:${info.lastError ?? ''}`); }
  contextWindow(model: string, window: number): void { this.log.push(`context_window:${model}:${window}`); }
}

function tsAnswer(c: Call): Answer {
  const a: Answer = { out: '', on: false };
  switch (c.op) {
    case 'claude': case 'pi': {
      const sink = new IdSink();
      const tl = c.op === 'claude' ? newClaude(sink) : newPi(sink);
      a.lines = c.lines!.map(line => {
        const before = sink.log.length;
        tl.feed(line);
        return sink.log.slice(before);
      });
      const before = sink.log.length;
      tl.exit({ code: 7, signal: 'SIGTERM', lastError: 'tail' });
      a.exit = sink.log.slice(before);
      a.out = `${tl.name()}/${tl.granularity()}`;
      break;
    }
    case 'usage': {
      const p = newStreamParser(c.harness!);
      a.tokens = [];
      a.texts = [];
      for (const line of c.lines!) {
        p.feed(line);
        a.tokens.push(p.tokens());
        a.texts.push(p.text());
      }
      break;
    }
    case 'canonical': a.out = claudeCanonicalError(c.category!, c.status!, c.terminal!, c.message!); break;
    case 'supports': a.on = supportsUsage(c.harness!); break;
  }
  // Go's encoder omits empty slices (omitempty): match its answer shape.
  for (const key of ['lines', 'exit', 'tokens', 'texts'] as const) if (a[key]?.length === 0) delete a[key];
  return a;
}

// ---- the corpus ----

function walk(root: string, out: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith('.jsonl')) out.push(path);
  }
  return out;
}

const lines = (path: string) => readFileSync(path, 'utf8').split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== '');

// The recorded streams, by repository path: the Go testdata kept in the corpus, the rest frozen in the table.
const recordedStreams = [
  ...[...walk(`${repoRoot}conformance/corpus/dev28/go-testdata/supervise/testdata`), ...walk(`${repoRoot}conformance/corpus/dev28/go-testdata/task/testdata`)]
    .map(path => ({ name: path.slice(repoRoot.length), lines: lines(path) })),
  ...Object.entries(table.streams).map(([name, ls]) => ({ name, lines: ls })),
].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const edgeLines = [
  '', ' ', '\r', '\u0085', '﻿{"type":"system","subtype":"init"}', ' {"type":"system","subtype":"init"}　',
  'null', 'true', '"text"', '[1,2]', '{}', '{"type":""}', '{"type":null}', '{"type":7}', 'not json', '{"type":"x"',
  '{"type":"system","subtype":"api_retry","error_status":529,"error":{"type":"overloaded_error","message":" busy "}}',
  '{"type":"system","subtype":"api_retry","error":"rate_limit"}',
  '{"type":"system","subtype":"api_retry","error":["x"],"error_status":null}',
  '{"type":"assistant","error":{"type":5,"message":"m"},"message":{"content":[{"type":"text","text":" t "}]}}',
  '{"type":"assistant","error":"billing_error","message":{"content":[{"type":"text","text":"  "},{"type":"text","text":"a"},{"type":"text","text":"b"}]}}',
  '{"type":"result","subtype":"error_during_execution","errors":[null,"x"],"terminal_reason":"malformed_tool_use_exhausted"}',
  '{"type":"result","subtype":"","is_error":true,"result":"  "}',
  '{"type":"result","subtype":"success","is_error":true,"api_error_status":402}',
  '{"type":"result","subtype":"success","modelUsage":{"a":{"contextWindow":1.9},"b":{"contextWindow":9007199254740992},"c":null,"d":[],"e":{"contextWindow":-1}}}',
  '{"type":"result","subtype":"success","modelUsage":{"a":5}}',
  '{"type":"stream_event","event":[]}', '{"type":"stream_event","event":{"type":5,"delta":{"type":"text_delta"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","delta":"text_delta"}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"signature_delta"}}}',
  '{"type":"user","message":{"content":"plain"}}', '{"type":"user","message":{"content":[{"type":"tool_result"},5,null]}}',
  '{"type":"user","message":null}', '{"type":"assistant","message":{"content":{"type":"tool_use"}}}',
  '{"type":"tool_progress","parent_tool_use_id":"p"}', '{"type":"rate_limit_event","parent_tool_use_id":"p"}',
  '{"type":"command_lifecycle","command_uuid":"u","state":"queued"}', '{"type":"control_request","request_id":"r"}',
  '{"type":"agent_end","messages":"x"}', '{"type":"agent_end","messages":[{"stopReason":"error"},{"role":"user"}]}',
  '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"  "}]}',
  '{"type":"agent_end","messages":[5,{"role":"assistant","stopReason":"stop"},{"role":"x"}]}',
  '{"type":"agent_end","willRetry":"yes"}', '{"type":"message_start","message":"x"}',
  '{"type":"message_start","message":{"role":"assistant","stopReason":"error"}}',
  '{"type":"message_start","message":{"role":"user","stopReason":"error","errorMessage":"e"}}',
  '{"type":"turn_end","message":{"stopReason":"error","errorMessage":5}}',
  '{"type":"message_update","assistantMessageEvent":"x"}', '{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta"}}',
  '{"type":"tool_execution_start","toolCallId":"c","toolName":"bash","args":  {  "command" : "ls"  }  }',
  '{"type":"tool_execution_start","toolCallId":"c","toolName":"bash"}', '{"type":"tool_execution_start","toolCallId":5}',
  // duplicate keys: Go's json.RawMessage (and JSON.parse) keep the last
  '{"type":"tool_execution_start","toolCallId":"c","toolName":"bash","args":{"a":1},"args": {"b" : 2}}',
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"N","input":{"a":1},"input":{"b":2}}]}}',
  '{"type":"assistant","message":{"content":[]},"message":{"content":[{"type":"tool_use","id":"t","name":"N","input":{"c":3}}]}}',
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"N","input":{"x":1}}],"content":[{"type":"tool_use","id":"u","name":"M","input":[2]}]}}',
  '{"type":"tool_execution_update","toolCallId":"c","toolName":"subagent"}', '{"type":"tool_execution_end","toolName":"x"}',
  `{"type":"tool_execution_start","toolCallId":"c","toolName":"w","args":{"c":"${'界'.repeat(2730)}a"}}`,
  `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"W","input":{"c":"${'😀'.repeat(2048)}"}}]}}`,
  `{"type":"result","subtype":"error_max_turns","result":"${'a'.repeat(399)}界"}`,
  `{"type":"result","subtype":"error_max_turns","result":"${'a'.repeat(398)}😀"}`,
  '{"type":"message_end","message":{"role":"assistant","content":"s","usage":{"input":1,"output":2,"cacheRead":3,"cacheWrite":4}}}',
  '{"type":"message_end","message":{"role":"assistant","stopReason":"aborted","usage":{"input":9}}}',
  '{"type":"message_end","message":{"role":"assistant","usage":{"input":1.5}}}',
  '{"type":"message_update","usage":{"input":1e21}}', '{"type":"message_update","usage":null}',
  '{"type":"assistant","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":2,"cache_creation_input_tokens":3,"cache_read_input_tokens":4},"content":"txt"}}',
  '{"type":"assistant","message":{"id":"m","usage":{"input_tokens":100}}}', '{"type":"result","usage":{"input_tokens":7},"result":""}',
];

// mulberry32: a seeded generator, so every run builds the same corpus.
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const types = ['system', 'stream_event', 'assistant', 'user', 'result', 'rate_limit_event', 'tool_progress', 'command_lifecycle',
  'agent_start', 'turn_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'tool_execution_start',
  'tool_execution_update', 'tool_execution_end', 'response', 'extension_ui_request', 'agent_settled', 'unknown'];
const pool: unknown[] = [null, 0, 5, -3, 1.5, 1e21, 429, 503, 529, 'x', '', '  pad  ', true, false, [], {}, ['a', null], [1],
  { type: 'text', text: 't' }, { type: 'overloaded', message: 'busy' }, 'rate_limit', 'error', 'aborted', 'subagent', 'toolu_x',
  'success', 'init', 'api_retry', 'tool_use', 'tool_result', 'text_delta', 'thinking_delta', 'input_json_delta', 'toolcall_delta',
  'assistant', 'stop', 'toolUse', 'malformed_tool_use_exhausted', { contextWindow: 1000 },
  [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_result', tool_use_id: 'tu' }]];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A JSON serialization with spaces around every token (the raw-text paths must keep them). */
function spaced(v: unknown): string {
  if (Array.isArray(v)) return `[ ${v.map(spaced).join(' , ')} ]`;
  if (isObject(v)) return `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)} : ${spaced(x)}`).join(' , ')} }`;
  return JSON.stringify(v) ?? 'null';
}

function containers(v: unknown, depth = 0, out: (Record<string, unknown> | unknown[])[] = []): (Record<string, unknown> | unknown[])[] {
  if (depth > 4) return out;
  if (Array.isArray(v)) { out.push(v); v.forEach(x => containers(x, depth + 1, out)); }
  else if (isObject(v)) { out.push(v); Object.values(v).forEach(x => containers(x, depth + 1, out)); }
  return out;
}

function mutate(line: string, r: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const op = r();
  if (op < 0.06) return line.slice(0, Math.floor(r() * line.length));
  if (op < 0.09) return `${pick(['﻿', '\u0085', ' \t', '　'])}${line}${pick(['', ' ', '\r', ' '])}`;
  let v: unknown;
  try { v = JSON.parse(line); } catch { return `{"type":${JSON.stringify(pick(types))}}`; }
  if (!isObject(v) || line.length > 200_000) return line;
  if (op < 0.16) return spaced(v);
  if (op < 0.26) v.type = pick(types);
  else if (op < 0.33) v.parent_tool_use_id = pick(['toolu_p', '', null, 5]);
  else {
    const holder = pick(containers(v));
    if (Array.isArray(holder)) {
      if (holder.length) holder[Math.floor(r() * holder.length)] = pick(pool);
      else holder.push(pick(pool));
    } else {
      const keys = Object.keys(holder);
      const key = keys.length ? pick(keys) : 'type';
      const how = r();
      if (how < 0.2) delete holder[key];
      else if (how < 0.3) holder[key] = `${'a'.repeat(Math.floor(r() * 400))}${'界😀'.repeat(Math.floor(r() * 2100))}`;
      else holder[key] = structuredClone(pick(pool));
    }
  }
  return r() < 0.25 ? spaced(v) : JSON.stringify(v);
}

function corpus(): { name: string; lines: string[] }[] {
  const r = rng(286_29);
  const streams = recordedStreams.map(s => ({ name: s.name, lines: [...s.lines] }));
  streams.push({ name: 'go-test-inline', lines: [...table.go_test_inline] }, { name: 'edge', lines: edgeLines });
  const mutated = streams.map(s => ({
    name: `${s.name} (mutated)`,
    lines: s.lines.flatMap(line => r() < 0.5 ? [mutate(line, r)] : [line, mutate(line, r), mutate(line, r)]),
  }));
  return [...streams, ...mutated];
}

// Go emits a result's context_window signals in map order, which Go randomizes; TS emits them in JSON key order. The
// comparison takes each line's run of them as a set (interface.md §2).
function windowsAsSet(a: Answer): Answer {
  a.lines = a.lines?.map(signals => {
    const windows = signals.filter(s => s.startsWith('context_window:')).sort();
    let k = 0;
    return signals.map(s => s.startsWith('context_window:') ? windows[k++]! : s);
  });
  return a;
}

function compare(which: string, calls: Call[], label: (i: number) => string): number {
  const want = goAnswers(which, calls).map(windowsAsSet);
  assert.equal(want.length, calls.length);
  let checked = 0;
  calls.forEach((c, i) => {
    const got = windowsAsSet(tsAnswer(c));
    const w = want[i]!;
    if (w.lines) {
      // line by line first: the first difference names its line
      w.lines.forEach((signals, j) => assert.deepEqual(got.lines?.[j], signals, `${label(i)} line ${j + 1}: ${c.lines![j]!.slice(0, 300)}`));
    }
    assert.deepEqual(got, w, label(i));
    checked += c.lines?.length ?? 1;
  });
  return checked;
}

test('xval: the translators equal Go signal for signal over every recorded stream and its mutations', opts, () => {
  const streams = corpus();
  const calls: Call[] = streams.flatMap(s => [{ op: 'claude', lines: s.lines }, { op: 'pi', lines: s.lines }]);
  const checked = compare('translators', calls, i => `${calls[i]!.op} ${streams[Math.floor(i / 2)]!.name}`);
  assert.ok(recordedStreams.length >= 60, `recorded streams ${recordedStreams.length}`);
  assert.ok(checked > 15_000, `lines checked ${checked}`);
});

test('xval: the task usage parser equals Go token for token and text for text', opts, () => {
  const streams = corpus();
  const calls: Call[] = streams.flatMap(s => [
    { op: 'usage', harness: 'claude', lines: s.lines }, { op: 'usage', harness: 'pi', lines: s.lines },
  ]);
  compare('usage', calls, i => `usage ${calls[i]!.harness} ${streams[Math.floor(i / 2)]!.name}`);
  const supports = ['pi', 'claude', 'x', '', 'Claude'].map(harness => ({ op: 'supports', harness }));
  compare('supports', supports, i => `supports ${supports[i]!.harness}`);
});

test('xval: the D7 canonical text equals Go byte for byte over the category × status × reason × message grid', opts, () => {
  const categories = ['', 'rate_limit', ' RATE_LIMIT ', 'overloaded', 'overloaded_error', 'authentication_failed', 'oauth_org_not_allowed',
    'account_on_hold', 'cloud_credential_error', 'billing_error', 'model_not_found', 'server_error', 'invalid_request', ' Odd '];
  const statuses = [0, -1, 400, 401, 402, 403, 404, 429, 499, 500, 503, 529, 599, 600];
  const reasons = ['', 'malformed_tool_use_exhausted', 'api_error'];
  const messages = ['', '  ', ' m ', 'Credit balance is too low', 'Connection error.', 'NO RESPONSE FROM API',
    'server error mid-response', `${'a'.repeat(399)}界`, `${'b'.repeat(398)}😀`, '界'.repeat(200), '\u0085x '];
  const calls: Call[] = [];
  for (const category of categories) for (const status of statuses) for (const terminal of reasons) for (const message of messages) {
    calls.push({ op: 'canonical', category, status, terminal, message });
  }
  assert.equal(compare('canonical', calls, i => `canonical ${JSON.stringify(calls[i])}`), calls.length);
});
