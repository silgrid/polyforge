// The Go sessionjsonl tests on the TS port (polyforge#286 dev.29 D3a): one
// node:test case per `func Test…` of internal/polyforge/sessionjsonl
// (sessionjsonl_test.go, contextusage_test.go, timeline_test.go), same name,
// same assertions. (main_test.go's TestMain isolates HOME/XDG for the Go
// package; these tests touch only their own temp dirs.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRFC3339Nano } from '@polyforge/pf-core/capsule';
import type { protocol } from '@polyforge/pf-core/contract';
import { ContextReader, newContextReader, tail, timeline, type Context, type Record as SessionRecord } from '@polyforge/pf-engine/sessionjsonl';

const T = { timeout: 60_000 };
const ZERO: Context = { tokens: 0, tokensKnown: false, model: '', at: '' };

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'd3a-sj-'));
  process.on('exit', () => rmSync(d, { recursive: true, force: true }));
  return d;
}

// ---- sessionjsonl_test.go ---------------------------------------------------

function writeT(content: string): string {
  const p = join(tempDir(), 'live.jsonl');
  writeFileSync(p, content);
  return p;
}

const raws = (recs: SessionRecord[]) => recs.map((r) => r.raw);

test('TestTailBounds', T, async () => {
  const p = writeT('l1\nl2\nl3\nl4\nl5\n');
  const got = await tail(p, 3);
  assert.deepEqual(raws(got), ['l3', 'l4', 'l5']);
  for (const r of got) assert.equal(r.torn, false, `record ${r.line} must not be torn in a newline-terminated file`);
  assert.equal(got[0]!.line, 3);
  assert.equal(got[2]!.line, 5);
  assert.equal((await tail(p, 0)).length, 5);
  assert.equal((await tail(p, -7)).length, 5);
  assert.equal((await tail(p, 99)).length, 5);
});

test('TestTornLastLine', T, async () => {
  const p = writeT('{"type":"turn"}\n{"type":"spe');
  const recs = await tail(p, 0);
  assert.equal(recs.length, 2);
  const last = recs[recs.length - 1]!;
  assert.ok(last.torn && last.raw === '{"type":"spe', JSON.stringify(last));
  const bounded = await tail(p, 1);
  assert.ok(bounded.length === 1 && bounded[0]!.torn);
});

test('TestMalformedAndTyping', T, async () => {
  const p = writeT('not json at all\n' + '{"type":"message_end"}\n' + '{"kind":"ctl"}\n' + '{"timestamp":"2026-01-02T03:04:05Z","type":"turn"}\n' + '{"ts":42}\n' + '[1,2,3]\n');
  const recs = await tail(p, 0);
  assert.equal(recs.length, 6);
  assert.deepEqual(recs.map((r) => r.type), ['raw', 'message_end', 'ctl', 'turn', 'object', 'json']);
  assert.equal(recs[0]!.at, '');
  assert.equal(recs[3]!.at, '2026-01-02T03:04:05Z');
  assert.equal(recs[4]!.at, '');
});

test('TestMissingFileIsError', T, async () => {
  await assert.rejects(tail(join(tempDir(), 'absent.jsonl'), 5), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
});

// ---- contextusage_test.go ---------------------------------------------------

function writeSession(lines: string[]): string {
  const p = join(tempDir(), 'session.jsonl');
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

async function readFresh(harness: string, lines: string[]): Promise<Context> {
  return newContextReader(harness).read(writeSession(lines));
}

const ts = (sec: string) => '2026-01-02T03:04:' + sec + '.000Z';

const piLines = [
  `{"type":"session","version":3,"id":"s1","timestamp":"${ts('00')}","cwd":"/tmp/capsule"}`,
  `{"type":"model_change","id":"e1","parentId":null,"timestamp":"${ts('01')}","provider":"example-gateway","modelId":"model-a"}`,
  `{"type":"message","id":"e2","parentId":"e1","timestamp":"${ts('02')}","message":{"role":"user","content":[{"type":"text","text":"hello"}],"timestamp":1}}`,
  `{"type":"message","id":"e3","parentId":"e2","timestamp":"${ts('03')}","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"a"}}],"provider":"example-gateway","model":"model-a","usage":{"input":100,"output":20,"cacheRead":0,"cacheWrite":0,"totalTokens":120},"stopReason":"toolUse","timestamp":2}}`,
  `{"type":"message","id":"e4","parentId":"e3","timestamp":"${ts('04')}","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"abcd"}],"timestamp":3}}`,
  `{"type":"message","id":"e5","parentId":"e4","timestamp":"${ts('05')}","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"bash","arguments":{"command":"ls"}}],"provider":"example-gateway","model":"model-a","usage":{"input":1000,"output":10,"cacheRead":500,"cacheWrite":90,"totalTokens":0},"stopReason":"toolUse","timestamp":4}}`,
  `{"type":"message","id":"e6","parentId":"e5","timestamp":"${ts('06')}","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","content":[{"type":"text","text":"${'x'.repeat(40)}"}],"timestamp":5}}`,
];
const piInvalidUsage = [
  `{"type":"message","id":"e7","parentId":"e6","timestamp":"${ts('07')}","message":{"role":"assistant","content":[],"provider":"example-gateway","model":"model-a","usage":{"input":90000,"output":9,"cacheRead":0,"cacheWrite":0,"totalTokens":90009},"stopReason":"error","timestamp":6}}`,
  `{"type":"message","id":"e8","parentId":"e7","timestamp":"${ts('08')}","message":{"role":"assistant","content":[],"provider":"example-gateway","model":"model-a","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0},"stopReason":"stop","timestamp":7}}`,
];
const piCompaction = [
  `{"type":"compaction","id":"e9","parentId":"e8","timestamp":"${ts('09')}","summary":"the story so far","firstKeptEntryId":"e6","tokensBefore":1610}`,
  `{"type":"message","id":"e10","parentId":"e9","timestamp":"${ts('10')}","message":{"role":"user","content":[{"type":"text","text":"go on"}],"timestamp":8}}`,
];
const piAfterCompaction = [
  `{"type":"message","id":"e11","parentId":"e10","timestamp":"${ts('11')}","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"provider":"example-gateway","model":"model-a","usage":{"input":300,"output":30,"cacheRead":70,"cacheWrite":0,"totalTokens":400},"stopReason":"stop","timestamp":9}}`,
];

test('TestContextUsagePiSession', T, async () => {
  assert.deepEqual(await readFresh('pi', piLines.slice(0, 3)), { tokens: 2, tokensKnown: true, model: 'example-gateway/model-a', at: ts('02') });
  const want: Context = { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at: ts('06') };
  assert.deepEqual(await readFresh('pi', piLines), want);
  let got = await readFresh('pi', [...piLines, ...piInvalidUsage]);
  assert.ok(got.tokensKnown && got.tokens === 1610 && got.model === want.model, JSON.stringify(got));
  got = await readFresh('pi', [...piLines, ...piInvalidUsage, ...piCompaction]);
  assert.ok(!got.tokensKnown && got.tokens === 0, JSON.stringify(got));
  assert.equal(got.model, 'example-gateway/model-a');
  assert.deepEqual(await readFresh('pi', [...piLines, ...piInvalidUsage, ...piCompaction, ...piAfterCompaction]), {
    tokens: 400, tokensKnown: true, model: 'example-gateway/model-a', at: ts('11'),
  });
});

const claudeLines = [
  `{"type":"user","isSidechain":false,"uuid":"u1","timestamp":"${ts('00')}","message":{"role":"user","content":"hi"}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"id":"m1","role":"assistant","model":"claude-model-x","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":5}}}`,
  `{"type":"assistant","isSidechain":true,"uuid":"s1","timestamp":"${ts('02')}","message":{"id":"m2","role":"assistant","model":"claude-model-side","content":[{"type":"text","text":"y"}],"usage":{"input_tokens":900000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a2","timestamp":"${ts('03')}","message":{"id":"m3","role":"assistant","model":"claude-model-x","content":[{"type":"text","text":"z"}],"usage":{"input_tokens":20,"cache_creation_input_tokens":100,"cache_read_input_tokens":4000,"output_tokens":50}}}`,
  `{"type":"assistant","isSidechain":false,"uuid":"a3","timestamp":"${ts('04')}","message":{"id":"m4","role":"assistant","model":"<synthetic>","content":[{"type":"text","text":"API error"}],"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}`,
];
const claudeCompact = [`{"type":"system","subtype":"compact_boundary","isSidechain":false,"uuid":"b1","timestamp":"${ts('05')}","compactMetadata":{"trigger":"auto","preTokens":4170,"postTokens":900}}`];
const claudeCompactNoReport = [`{"type":"system","subtype":"compact_boundary","isSidechain":false,"uuid":"b2","timestamp":"${ts('06')}","compactMetadata":{"trigger":"auto","preTokens":5000}}`];

test('TestContextUsageClaudeSession', T, async () => {
  assert.deepEqual(await readFresh('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
  assert.deepEqual(await readFresh('claude', [...claudeLines, ...claudeCompact]), { tokens: 900, tokensKnown: true, model: 'claude-model-x', at: ts('05') });
  const got = await readFresh('claude', [...claudeLines, ...claudeCompact, ...claudeCompactNoReport]);
  assert.ok(!got.tokensKnown && got.tokens === 0 && got.model === 'claude-model-x', JSON.stringify(got));
});

test('TestContextUsageUnknown', T, async () => {
  const dir = tempDir();
  assert.deepEqual(await newContextReader('pi').read(join(dir, 'missing.jsonl')), ZERO);
  assert.deepEqual(await newContextReader('claude').read(join(dir, 'missing.jsonl')), ZERO);
  const empty = join(dir, 'empty.jsonl');
  writeFileSync(empty, '');
  for (const h of ['pi', 'claude']) assert.deepEqual(await newContextReader(h).read(empty), ZERO, `${h} empty file`);
  const noReply = [claudeLines[0]!, `{"type":"system","subtype":"init","isSidechain":false,"uuid":"y1","timestamp":"${ts('01')}","content":"started"}`];
  assert.deepEqual(await readFresh('claude', noReply), ZERO);
});

test('TestContextUsageModelIsSanitized', T, async () => {
  const bad = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"model with spaces\\n","usage":{"input_tokens":1,"output_tokens":1}}}`];
  const got = await readFresh('claude', bad);
  assert.ok(got.model === '' && got.tokens === 2, JSON.stringify(got));
  const long = [`{"type":"assistant","isSidechain":false,"uuid":"a1","timestamp":"${ts('01')}","message":{"role":"assistant","model":"${'m'.repeat(129)}","usage":{"input_tokens":1,"output_tokens":1}}}`];
  assert.equal((await readFresh('claude', long)).model, '');
});

test('TestContextUsageReadsOnlyAppendedBytes', T, async (t) => {
  for (const tc of [
    { harness: 'pi', lines: [...piLines, ...piInvalidUsage] },
    { harness: 'claude', lines: [...claudeLines, ...claudeCompact] },
  ]) {
    await t.test(tc.harness, async () => {
      const full = tc.lines.join('\n') + '\n';
      const want = await readFresh(tc.harness, tc.lines);
      // the first half ends mid-line: a torn record still being written
      let cut = Math.floor(full.length / 2);
      while (full[cut - 1] === '\n') cut++;
      const path = join(tempDir(), 'live.jsonl');
      writeFileSync(path, full.slice(0, cut));
      const r = newContextReader(tc.harness);
      await r.read(path);
      // blank out what was already read (same length) and append the rest: a
      // reader that re-read the file from the start would see nothing of the first half
      const consumed = full.slice(0, cut).lastIndexOf('\n') + 1;
      writeFileSync(path, ' '.repeat(consumed - 1) + '\n' + full.slice(consumed));
      assert.deepEqual(await r.read(path), want, 'incremental read');
      // another path starts over
      const other = writeSession(tc.lines.slice(0, 2));
      assert.deepEqual(await r.read(other), await readFresh(tc.harness, tc.lines.slice(0, 2)), 'after a path change');
    });
  }
});

test('TestContextUsageFeedLines', T, () => {
  const feed = (harness: string, lines: string[]): Context => {
    const r: ContextReader = newContextReader(harness);
    assert.deepEqual(r.context(), ZERO, `${harness}: before any line`);
    let got = ZERO;
    for (const line of lines) got = r.feed(Buffer.from(line));
    assert.deepEqual(r.context(), got, `${harness}: context() is the last feed answer`);
    return got;
  };
  const piWant: Context = { tokens: 1610, tokensKnown: true, model: 'example-gateway/model-a', at: ts('06') };
  assert.deepEqual(feed('pi', piLines), piWant);
  assert.deepEqual(feed('claude', claudeLines), { tokens: 4170, tokensKnown: true, model: 'claude-model-x', at: ts('03') });
  assert.deepEqual(feed('pi', [...piLines, '', 'Reading session...', '{"type":"message","message":']), piWant, 'junk lines changed the pi value');
  const got = feed('pi', [...piLines, ...piCompaction]);
  assert.ok(!got.tokensKnown && got.model === 'example-gateway/model-a', JSON.stringify(got));
});

// ---- timeline_test.go -------------------------------------------------------

function writeTranscript(body: string): string {
  const p = join(tempDir(), 'session.jsonl');
  writeFileSync(p, body);
  return p;
}

type Short = { role: string; kind: string; text?: string; tool?: string; id?: string; input?: string; isErr?: boolean };

function shorten(es: protocol.TranscriptEntry[]): Required<Short>[] {
  return es.map((e) => ({ role: e.role, kind: e.kind, text: e.text ?? '', tool: e.tool ?? '', id: e.tool_call_id ?? '', input: e.input ?? '', isErr: e.is_error ?? false }));
}

function assertEntries(got: protocol.TranscriptEntry[], want: Short[]): void {
  assert.deepEqual(shorten(got), want.map((w) => ({ text: '', tool: '', id: '', input: '', isErr: false, ...w })));
}

const piSession = `{"type":"session","version":3,"id":"s1","timestamp":"2026-11-30T10:00:00.000Z","cwd":"/capsule"}
{"type":"model_change","id":"a","timestamp":"2026-11-30T10:00:00.001Z","provider":"p","modelId":"m"}
{"type":"message","id":"b","timestamp":"2026-11-30T10:00:00.002Z","message":{"role":"system","content":"","sections":{"preamble":"harness boilerplate"}}}
{"type":"message","id":"c","timestamp":"2026-11-30T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"# This dispatch"},{"type":"image","data":"…"}]}}
{"type":"message","id":"d","timestamp":"2026-11-30T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"read first"},{"type":"thinking","thinking":""},{"type":"text","text":"Reading."},{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"ls -la"}}],"usage":{"totalTokens":5},"stopReason":"toolUse"}}
{"type":"message","id":"e","timestamp":"2026-11-30T10:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"bash","content":[{"type":"text","text":"line1"},{"type":"text","text":"line2"}],"isError":true}}
{"type":"message","id":"f","timestamp":"2026-11-30T10:00:04.000Z","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"502: upstream"}}
{"type":"compaction","id":"g","timestamp":"2026-11-30T10:00:05.000Z","summary":"earlier work summarized"}
{"type":"custom_message","id":"h","timestamp":"2026-11-30T10:00:06.000Z","customType":"x","content":"extension note","display":true}
{"type":"message","id":"i","timestamp":"2026-11-30T10:00:07.000Z","message":{"role":"user","content":"Owner reply: go on"}}
`;

async function entries(path: string, h: string, from: bigint | null, until: bigint | null, max: number): Promise<protocol.TranscriptEntry[]> {
  const r = await timeline(path, h, from, until, max);
  assert.equal(r.err, null);
  return r.entries;
}

test('TestTimelinePiRecords', T, async () => {
  const es = await entries(writeTranscript(piSession), 'pi', null, null, 0);
  assertEntries(es, [
    { role: 'user', kind: 'text', text: '# This dispatch' },
    { role: 'assistant', kind: 'thinking', text: 'read first' },
    { role: 'assistant', kind: 'text', text: 'Reading.' },
    { role: 'assistant', kind: 'tool_call', tool: 'bash', id: 'call_1', input: '{"command":"ls -la"}' },
    { role: 'tool', kind: 'tool_result', tool: 'bash', id: 'call_1', text: 'line1\nline2', isErr: true },
    { role: 'assistant', kind: 'error', text: '502: upstream' },
    { role: 'system', kind: 'compaction', text: 'earlier work summarized' },
    { role: 'system', kind: 'text', text: 'extension note' },
    { role: 'user', kind: 'text', text: 'Owner reply: go on' },
  ]);
  assert.equal(es[0]!.at, '2026-11-30T10:00:01.000Z');
});

const claudeSession = `{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-30T10:00:00.000Z","content":"# This dispatch"}
{"type":"user","isSidechain":false,"message":{"role":"user","content":"# This dispatch"},"uuid":"u1","timestamp":"2026-11-30T10:00:00.010Z","cwd":"/capsule","sessionId":"x"}
{"type":"attachment","attachment":{"type":"environment","snapshot":{"workingDirectory":"/capsule"}},"timestamp":"2026-11-30T10:00:00.011Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"thinking","thinking":"","signature":"sig"}]},"timestamp":"2026-11-30T10:00:01.000Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"thinking","thinking":"plan it"}]},"timestamp":"2026-11-30T10:00:01.100Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"git status"}}]},"timestamp":"2026-11-30T10:00:02.000Z"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"clean"}],"is_error":false}]},"toolUseResult":{"stdout":"clean"},"timestamp":"2026-11-30T10:00:03.000Z"}
{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>"},"timestamp":"2026-11-30T10:00:03.100Z"}
{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"subagent talk"}]},"timestamp":"2026-11-30T10:00:03.200Z"}
{"type":"system","subtype":"api_error","level":"error","error":{"message":"401 Invalid API key","formatted":"401 Invalid API key"},"timestamp":"2026-11-30T10:00:04.000Z"}
{"type":"assistant","message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"No response requested."}]},"timestamp":"2026-11-30T10:00:04.500Z"}
{"type":"assistant","isApiErrorMessage":true,"message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"API Error: 529 overloaded"}]},"timestamp":"2026-11-30T10:00:04.600Z"}
{"type":"system","subtype":"compact_boundary","content":"Conversation compacted","compactMetadata":{"postTokens":100},"timestamp":"2026-11-30T10:00:05.000Z"}
{"type":"user","isCompactSummary":true,"message":{"role":"user","content":[{"type":"text","text":"summary of the work"}]},"timestamp":"2026-11-30T10:00:05.100Z"}
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Owner reply: ship it"}]},"timestamp":"2026-11-30T10:00:06.000Z"}
{"type":"assistant","message":{"model":"claude-x","id":"m2","role":"assistant","content":[{"type":"text","text":"Done."}]},"timestamp":"2026-11-30T10:00:07.000Z"}
{"type":"cost-state","sessionId":"x","totalCostUSD":1}
`;

test('TestTimelineClaudeRecords', T, async () => {
  const es = await entries(writeTranscript(claudeSession), 'claude', null, null, 0);
  assertEntries(es, [
    { role: 'user', kind: 'text', text: '# This dispatch' },
    { role: 'assistant', kind: 'thinking', text: 'plan it' },
    { role: 'assistant', kind: 'tool_call', tool: 'Bash', id: 'toolu_1', input: '{"command":"git status"}' },
    { role: 'tool', kind: 'tool_result', tool: 'Bash', id: 'toolu_1', text: 'clean' },
    { role: 'system', kind: 'error', text: '401 Invalid API key' },
    { role: 'assistant', kind: 'error', text: 'API Error: 529 overloaded' },
    { role: 'system', kind: 'compaction', text: 'Conversation compacted' },
    { role: 'system', kind: 'compaction', text: 'summary of the work' },
    { role: 'user', kind: 'text', text: 'Owner reply: ship it' },
    { role: 'assistant', kind: 'text', text: 'Done.' },
  ]);
  for (const e of es) assert.ok(!((e.text ?? '') + (e.input ?? '')).includes('/capsule'), `a record's cwd/environment leaked into an entry: ${JSON.stringify(e)}`);
});

test('TestTimelineWindow', T, async () => {
  const body = `{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"one"}}
{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":"two"}}
{"type":"message","message":{"role":"user","content":"two-b (no stamp)"}}
{"type":"message","timestamp":"2026-11-30T10:00:03Z","message":{"role":"user","content":"three"}}
`;
  const p = writeTranscript(body);
  const at = (s: string) => parseRFC3339Nano(s)!;
  const texts = (es: protocol.TranscriptEntry[]) => es.map((e) => e.text ?? '').join('|');
  for (const tc of [
    { from: null, until: null, want: 'one|two|two-b (no stamp)|three' },
    { from: at('2026-11-30T10:00:02Z'), until: null, want: 'two|two-b (no stamp)|three' },
    { from: null, until: at('2026-11-30T10:00:03Z'), want: 'one|two|two-b (no stamp)' },
    { from: at('2026-11-30T10:00:02Z'), until: at('2026-11-30T10:00:03Z'), want: 'two|two-b (no stamp)' },
  ]) {
    assert.equal(texts(await entries(p, 'pi', tc.from, tc.until, 0)), tc.want, `window [${tc.from}, ${tc.until})`);
  }
});

test('TestTimelineTruncation', T, async () => {
  const body = `{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"交接文档全部读完了"}}
{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"c","name":"bash","arguments":{"command":"echo hi"}}]}}
{"type":"message","timestamp":"2026-11-30T10:00:03Z","message":{"role":"user","content":"abcd"}}
`;
  const p = writeTranscript(body);
  const es = await entries(p, 'pi', null, null, 4);
  assert.equal(es.length, 3);
  assert.ok(es[0]!.text === '交接文档' && es[0]!.truncated && es[0]!.full_chars === 9, JSON.stringify(es[0]));
  assert.ok(es[1]!.input === '{"co' && es[1]!.truncated && es[1]!.full_chars === '{"command":"echo hi"}'.length, JSON.stringify(es[1]));
  assert.ok(es[2]!.text === 'abcd' && !es[2]!.truncated && (es[2]!.full_chars ?? 0) === 0, JSON.stringify(es[2]));
  const whole = await entries(p, 'pi', null, null, 0);
  assert.ok(whole[0]!.text === '交接文档全部读完了' && !whole[0]!.truncated);
});

test('TestTimelineTornAndMalformed', T, async () => {
  const body =
    'garbage\n[1,2]\n\n' +
    '{"type":"message","timestamp":"2026-11-30T10:00:01Z","message":{"role":"user","content":"kept"}}\n' +
    '{"type":"message","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":"last, no newline"}}';
  assert.equal((await entries(writeTranscript(body), 'claude', null, null, 0)).length, 0, 'pi-shaped records read as claude must map to nothing');
  let es = await entries(writeTranscript(body), 'pi', null, null, 0);
  assert.ok(es.length === 2 && es[1]!.text === 'last, no newline', JSON.stringify(es));
  es = await entries(writeTranscript(body.slice(0, body.length - 10)), 'pi', null, null, 0);
  assert.ok(es.length === 1 && es[0]!.text === 'kept', 'a torn last line must be skipped');
  const r = await timeline(join(tempDir(), 'absent.jsonl'), 'pi', null, null, 0);
  assert.equal((r.err as NodeJS.ErrnoException | null)?.code, 'ENOENT', 'a missing transcript is os.ErrNotExist');
});
