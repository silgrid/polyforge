// The session-jsonl readers against Go's (polyforge#286 dev.29 D3a, gate G4):
// seeded pi and claude transcripts — every record shape the readers map, the
// type mismatches Go's decoder tolerates or refuses (lenient block lists, a
// null message, string numbers, out-of-range numbers), invalid UTF-8 in
// strings and in raw tool arguments, junk lines, CRLF, torn last lines —
// are read by internal/polyforge/sessionjsonl (through conformance/go/
// d3axval; its answers are frozen in conformance/tables/
// d3a-sessionjsonl-vectors.json, frozengo.ts) and by the TS port, and every
// answer is compared:
//
//   - tail (records, raw bytes, classification, timestamps);
//   - ContextReader: a fresh read per harness, the same lines fed one by
//     one, and an incremental read over appends, a torn tail and a rewrite;
//   - contextUsage's wire shape (json.Marshal bytes) under seeded windows;
//   - timeline (json.Marshal bytes of the entries) per harness, window and
//     cut bound;
//   - copyReadonly: the copy is the source's bytes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { go, marshal, protocol } from '@polyforge/pf-core/contract';
import { parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import { gotext } from '@polyforge/pf-core/config';
import { contextUsage, copyReadonly, newContextReader, tail, timeline, type Context } from '@polyforge/pf-engine/sessionjsonl';
import { Gen, INVALID, b64, bytes, goTable, js, unb64 } from '../stepcall/xvalkit.ts';

/** Go's answers, frozen (frozengo.ts). */
const runGo = goTable('d3a-sessionjsonl-vectors.json');

const TEXTS = ['', 'hello', 'x<y>&z', 'line\nbreak', '中文 交接文档全部读完了', '😀𝄞 astral', 'tab\t"q"\\', ` sp `, `bad${INVALID.ff}byte`, `s${INVALID.surrogate}`, '/capsule', ' '];
const NUMS = ['0', '1', '7', '120', '1.9', '-3', '1e2', '4611686018427387904', '4611686018427387905', '9.3e18', '"5"', 'null', 'true', '1e400'];
const STAMPS = ['"2026-01-02T03:04:00.000Z"', '"2026-01-02T03:04:05.5Z"', '"2026-01-02T11:04:06+08:00"', '"2026-01-02T03:04:07.123456789Z"', '"garbage"', '""', '5', 'null'];

function pick<T>(g: Gen, xs: readonly T[]): T {
  return g.pick(xs);
}

function m(k: string, raw: string): string {
  return js(k) + ':' + raw;
}

function obj(...members: (string | false)[]): string {
  return `{${members.filter(Boolean).join(',')}}`;
}

function text(g: Gen): string {
  return js(pick(g, TEXTS));
}

function args(g: Gen): string {
  return pick(g, ['{"command":"ls -la"}', ' { "path" : "a<b>" , "n" : [1, 2.50] } ', '"pre-encoded {x}"', '5', 'null', '[]', `{"bad":"${INVALID.ff}"}`, '{"deep":{"x":"&"}}']);
}

function blocksOf(g: Gen, kinds: string[]): string {
  if (g.chance(0.15)) return pick(g, [text(g), 'null', '5', '{"type":"text","text":"not a list"}']);
  const bs = Array.from({ length: g.int(4) }, () => {
    if (g.chance(0.08)) return pick(g, ['null', '"x"', '5', '[1]']);
    const k = pick(g, kinds);
    switch (k) {
      case 'text':
        return obj(m('type', '"text"'), g.chance(0.9) && m('text', g.chance(0.1) ? pick(g, ['null', '5']) : text(g)));
      case 'image':
        return obj(m('type', '"image"'), m('data', '"…"'));
      case 'thinking':
        return obj(m('type', '"thinking"'), m('thinking', text(g)), g.chance(0.3) && m('signature', '"sig"'));
      case 'toolCall':
        return obj(m('type', '"toolCall"'), m('id', js(pick(g, ['c1', 'c2', '']))), m('name', js(pick(g, ['bash', 'read', '']))), g.chance(0.9) && m('arguments', args(g)));
      case 'tool_use':
      case 'server_tool_use':
        return obj(m('type', js(k)), m('id', js(pick(g, ['toolu_1', 'toolu_2', '']))), m('name', js(pick(g, ['Bash', 'Read']))), g.chance(0.9) && m('input', args(g)));
      case 'tool_result':
        return obj(m('type', '"tool_result"'), m('tool_use_id', js(pick(g, ['toolu_1', 'toolu_2', 'toolu_9']))), m('content', blocksOf(g, ['text', 'image'])), g.chance(0.5) && m('is_error', pick(g, ['true', 'false', '"true"'])));
    }
    return obj(m('type', js(k)));
  });
  return `[${bs.join(',')}]`;
}

function usage(g: Gen, keys: string[]): string {
  if (g.chance(0.08)) return pick(g, ['null', '"x"', '[]']);
  return obj(...keys.filter(() => g.chance(0.7)).map((k) => m(k, pick(g, NUMS))));
}

function piLine(g: Gen): string {
  const ts = g.chance(0.9) && m('timestamp', pick(g, STAMPS));
  switch (g.int(9)) {
    case 0:
      return obj(m('type', '"model_change"'), ts, m('provider', js(pick(g, ['example-gateway', '', 'bad provider']))), m('modelId', js(pick(g, ['model-a', 'm'.repeat(130), 'x/y:z@1+2-3']))));
    case 1:
      return obj(m('type', '"compaction"'), ts, m('summary', text(g)));
    case 2:
      return obj(m('type', '"branch_summary"'), ts, m('summary', text(g)));
    case 3:
      return obj(m('type', '"custom_message"'), ts, m('content', blocksOf(g, ['text', 'image'])));
    case 4:
      return obj(m('type', '"session"'), ts, m('cwd', '"/capsule"'));
  }
  const role = pick(g, ['user', 'assistant', 'assistant', 'toolResult', 'custom', 'system', 'bashExecution', 'branchSummary', 'compactionSummary', '']);
  let msg: string;
  switch (role) {
    case 'assistant':
      msg = obj(
        m('role', '"assistant"'),
        m('content', blocksOf(g, ['text', 'thinking', 'toolCall', 'image'])),
        g.chance(0.7) && m('provider', js(pick(g, ['example-gateway', '']))),
        g.chance(0.7) && m('model', js(pick(g, ['model-a', 'model b']))),
        g.chance(0.8) && m('usage', usage(g, ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'])),
        g.chance(0.8) && m('stopReason', js(pick(g, ['stop', 'toolUse', 'error', 'aborted']))),
        g.chance(0.2) && m('errorMessage', text(g)),
      );
      break;
    case 'toolResult':
      msg = obj(m('role', '"toolResult"'), m('toolCallId', '"c1"'), m('toolName', '"bash"'), m('content', blocksOf(g, ['text', 'image'])), g.chance(0.5) && m('isError', pick(g, ['true', 'false', '1'])));
      break;
    case 'system':
      msg = obj(m('role', '"system"'), m('content', blocksOf(g, ['text'])), g.chance(0.5) && m('sections', pick(g, ['{"a":"boilerplate","b":null}', '{"a":5}', 'null', '{"z":"中文"}'])), g.chance(0.4) && m('toolsAdded', pick(g, ['null', '[{"name":"x" , "d":"<&>"}]', '"t"'])));
      break;
    case 'bashExecution':
      msg = obj(m('role', '"bashExecution"'), m('command', text(g)), m('output', text(g)));
      break;
    case 'branchSummary':
    case 'compactionSummary':
      msg = obj(m('role', js(role)), m('summary', text(g)));
      break;
    default:
      msg = obj(m('role', js(role)), m('content', blocksOf(g, ['text', 'image'])));
  }
  if (g.chance(0.05)) msg = pick(g, ['null', '"x"', '[]']);
  return obj(m('type', '"message"'), ts, g.chance(0.95) && m('message', msg));
}

function claudeLine(g: Gen): string {
  const ts = g.chance(0.9) && m('timestamp', pick(g, STAMPS));
  const side = g.chance(0.15) && m('isSidechain', pick(g, ['true', 'false', '"true"']));
  switch (g.int(6)) {
    case 0: {
      const sub = pick(g, ['api_error', 'compact_boundary', 'init']);
      return obj(m('type', '"system"'), m('subtype', js(sub)), side, ts,
        g.chance(0.6) && m('content', text(g)),
        sub === 'api_error' && g.chance(0.7) && m('error', obj(g.chance(0.6) && m('formatted', text(g)), g.chance(0.6) && m('message', text(g)))),
        sub === 'compact_boundary' && g.chance(0.8) && m('compactMetadata', g.chance(0.1) ? 'null' : obj(g.chance(0.8) && m('postTokens', pick(g, ['900', '0', '-1', '1.5', '"5"', 'null', '1e19'])))));
    }
    case 1:
    case 2: {
      const content = g.chance(0.3) ? text(g) : blocksOf(g, ['text', 'tool_result', 'image']);
      return obj(m('type', '"user"'), side, ts, g.chance(0.1) && m('isMeta', 'true'), g.chance(0.1) && m('isCompactSummary', 'true'), g.chance(0.95) && m('message', g.chance(0.05) ? 'null' : obj(m('role', '"user"'), m('content', content))));
    }
    case 3:
      return obj(m('type', js(pick(g, ['queue-operation', 'attachment', 'cost-state']))), ts, m('content', text(g)));
  }
  const msg = obj(
    g.chance(0.9) && m('model', js(pick(g, ['claude-x', '<synthetic>', 'claude y', 'c'.repeat(129)]))),
    g.chance(0.7) && m('id', js(pick(g, ['m1', 'm2']))),
    m('content', blocksOf(g, ['text', 'thinking', 'tool_use', 'server_tool_use'])),
    g.chance(0.8) && m('usage', usage(g, ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'])),
  );
  return obj(m('type', '"assistant"'), side, ts, g.chance(0.1) && m('isApiErrorMessage', 'true'), g.chance(0.95) && m('message', g.chance(0.05) ? '[]' : msg));
}

const JUNK = ['', '   ', 'garbage', '[1,2]', '{"type":"message"', '"scalar"', '{"type":"x","n":1e400}', ' {"type":"compaction","summary":"nbsp"}', '{"kind":"k","t":5,"ts":"t"}'];

function transcript(g: Gen): Buffer {
  const lines = Array.from({ length: g.int(40) }, () => (g.chance(0.08) ? pick(g, JUNK) : g.chance(0.5) ? piLine(g) : claudeLine(g)));
  let body = lines.join(g.chance(0.85) ? '\n' : '\r\n');
  if (lines.length > 0 && g.chance(0.8)) body += '\n';
  else if (g.chance(0.5)) body += '{"type":"message","message":{"role":"user","content":"torn';
  return bytes(body);
}

function ctxAnswer(c: Context): Record<string, unknown> {
  return { tokens: String(c.tokens), known: c.tokensKnown, model: gotext.goQuote(c.model), at: gotext.goQuote(c.at) };
}

test('sessionjsonl xval: tail, ContextReader, contextUsage, timeline and copyReadonly equal Go', { timeout: 600_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-sjx-'));
  try {
    const g = new Gen(31337);
    const files = Array.from({ length: 100 }, (_, i) => {
      const p = join(root, `s${i}.jsonl`);
      const data = transcript(g);
      writeFileSync(p, data);
      return { p, data };
    });
    const stats = { records: 0, known: 0, entries: 0, cut: 0, usage: 0, invalid: 0 };

    // tail
    const tails = runGo(files.flatMap((f) => [0, 3].map((n) => ({ op: 'tail', path: f.p, n }))));
    for (const [i, f] of files.entries()) {
      for (const [k, n] of [0, 3].entries()) {
        const a = tails[2 * i + k]!;
        const got = (await tail(f.p, n)).map((r) => ({ line: r.line, raw: gotext.goQuote(r.raw), torn: r.torn, type: gotext.goQuote(r.type), at: gotext.goQuote(r.at) }));
        assert.deepEqual(got, a.records ?? [], `tail ${f.p} ${n}`);
        stats.records += got.length;
      }
    }

    // ContextReader: fresh, fed line by line; contextUsage of each
    for (const h of ['pi', 'claude']) {
      const feeds = files.map((f) => f.data.toString('latin1').split('\n').map((l) => b64(Buffer.from(l.length ? l : ' ', 'latin1'))));
      const ans = runGo(files.flatMap((f, i) => [
        { op: 'context_seq', harness: h, steps: [{ read: f.p }] },
        { op: 'context_seq', harness: h, steps: [...feeds[i]!.map((x) => ({ feed: x })), { context: true }] },
      ]));
      const usageOps: Record<string, unknown>[] = [];
      const usageWant: { c: Context; w: Record<string, number> }[] = [];
      for (const [i, f] of files.entries()) {
        const fresh = await newContextReader(h).read(f.p);
        assert.deepEqual([ctxAnswer(fresh)], ans[2 * i]!.contexts, `context ${h} ${f.p}: a fresh read`);
        const r = newContextReader(h);
        const got = feeds[i]!.map((x) => ctxAnswer(r.feed(unb64(x))));
        got.push(ctxAnswer(r.context()));
        assert.deepEqual(got, ans[2 * i + 1]!.contexts, `context ${h} ${f.p}: fed line by line`);
        if (fresh.tokensKnown) stats.known++;
        const w: Record<string, number> = {};
        if (g.chance(0.7) && fresh.model) w[fresh.model] = g.pick([0, 200000, 1000, -5]);
        if (g.chance(0.3)) w['other'] = 5;
        usageOps.push({ op: 'context_usage', context: { tokens: String(fresh.tokens), known: fresh.tokensKnown, model: fresh.model, at: fresh.at }, windows: w });
        usageWant.push({ c: fresh, w });
      }
      const ua = runGo(usageOps);
      for (const [i, { c, w }] of usageWant.entries()) {
        const u = contextUsage(c, w);
        assert.deepEqual(u === null ? null : gotext.encodeGoString(marshal(protocol.ContextUsage, u)), ua[i]!.usage === null ? null : unb64(ua[i]!.usage), `contextUsage ${h} ${i}`);
        if (u) stats.usage++;
      }
    }

    // ContextReader: incremental over appends, a torn tail and a rewrite
    for (const h of ['pi', 'claude']) {
      const seqs = files.slice(0, 60).map((f, i) => {
        const gp = join(root, `inc-${h}-${i}-g.jsonl`);
        const a = Math.floor(f.data.length / 3);
        const b = Math.floor((2 * f.data.length) / 3);
        const steps = [
          { write: { data: f.data.subarray(0, a) } },
          { read: true },
          { write: { data: f.data.subarray(0, b) } },
          { read: true },
          { write: { data: f.data } },
          { read: true },
          { read: true },
          { write: { data: f.data.subarray(0, a) } }, // rewritten shorter: starts over
          { read: true },
        ];
        return { gp, tp: join(root, `inc-${h}-${i}-t.jsonl`), steps };
      });
      const ans = runGo(
        seqs.map((s) => ({
          op: 'context_seq',
          harness: h,
          steps: s.steps.map((x) => ('write' in x ? { write: { path: s.gp, data: b64(x.write!.data) } } : { read: s.gp })),
        })),
      );
      for (const [i, s] of seqs.entries()) {
        const r = newContextReader(h);
        const got: Record<string, unknown>[] = [];
        for (const x of s.steps) {
          if ('write' in x) writeFileSync(s.tp, x.write!.data);
          else got.push(ctxAnswer(await r.read(s.tp)));
        }
        assert.deepEqual(got, ans[i]!.contexts, `incremental ${h} ${i}`);
      }
    }

    // timeline
    const bounds = ['', '2026-01-02T03:04:00Z', '2026-01-02T03:04:05.5Z', '2026-01-02T03:04:06Z', '2026-01-02T03:04:07.123456789Z', '0001-01-01T00:00:00Z'];
    const tq = files.flatMap((f) =>
      ['pi', 'claude'].map((h) => ({ op: 'timeline', path: f.p, harness: h, from: g.pick(bounds), until: g.chance(0.6) ? '' : g.pick(bounds), max: g.pick([0, 0, 1, 5, 40, -2]) })),
    );
    tq.push({ op: 'timeline', path: join(root, 'absent.jsonl'), harness: 'pi', from: '', until: '', max: 0 });
    const ta = runGo(tq);
    for (const [i, q] of tq.entries()) {
      const at = (s: string) => (s === '' ? null : parseRFC3339Nano(s));
      const r = await timeline(q.path, q.harness, at(q.from), at(q.until), q.max);
      assert.equal(r.err === null ? '' : r.err.message, ta[i]!.err, `timeline ${i}: the error`);
      assert.equal((r.err as NodeJS.ErrnoException | null)?.code === 'ENOENT', ta[i]!.notexist);
      const got = gotext.encodeGoString(r.entries.length === 0 ? 'null' : marshal(go.slice(protocol.TranscriptEntry), r.entries));
      assert.ok(got.equals(unb64(ta[i]!.entries)), `timeline ${i} ${q.path} ${q.harness} [${q.from}, ${q.until}) max ${q.max}:\n TS ${got}\n Go ${unb64(ta[i]!.entries)}`);
      stats.entries += r.entries.length;
      stats.cut += r.entries.filter((e) => e.truncated).length;
      stats.invalid += r.entries.filter((e) => /[\udc80-\udcff]/.test(e.input ?? '')).length;
    }

    // copyReadonly
    const cq = files.slice(0, 20).map((f, i) => ({ op: 'copy', src: f.p, dst: join(root, `copy-g-${i}`) }));
    cq.push({ op: 'copy', src: join(root, 'absent.jsonl'), dst: join(root, 'copy-g-absent') });
    const ca = runGo(cq);
    for (const [i, q] of cq.entries()) {
      const dst = join(root, `copy-t-${i}`);
      let err = '';
      try {
        await copyReadonly(q.src, dst);
      } catch (e) {
        err = (e as Error).message;
      }
      assert.equal(err, ca[i]!.err, `copy ${i}`);
      if (!err) assert.ok(readFileSync(dst).equals(readFileSync(q.dst)) && readFileSync(dst).equals(readFileSync(q.src)), `copy ${i}: bytes`);
    }

    t.diagnostic(`exercised ${JSON.stringify(stats)}`);
    // 100 transcripts (150 before the Go answers were frozen, cut to keep the table under 3 MB) reach fewer invalid bytes
    for (const [k, v] of Object.entries(stats)) assert.ok(v > (k === 'invalid' ? 4 : 10), `the fixtures exercise ${k} (${v})`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
