// The Go stepcall tests on the TS port (polyforge#286 dev.29 D3a): one
// node:test case per Go `func Test…` of internal/polyforge/stepcall
// (stepcall_test.go, usage_test.go, usage_scan_error_test.go,
// w501_body_language_test.go, w501_stamp_language_test.go), same name, same
// assertions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { AskKindMessage, type AskLine } from '../../../execution/src/capsule/index.ts';
import {
  DefaultLanguage, HubAttrs, HubFile, HubGet, HubWrapAttrs, KindCall, KindResult, LangEN, LangZhCN, OutcomeOK, StatusDone, StatusRewind,
  VerbHandoff, append, bodySectionsOf, checkBody, checkOp, handoffOf, keyRefs, labelsOf, path, read, readUsage, reentrySectionOf,
  renderSection, resolveRefs, stepHandoffs, type Header, type Labels, type Op,
} from '@polyforge/pf-engine/stepcall';
import { headingNames } from '../../src/stepcall/handoff.ts';
import { repoRoot } from '../../../../conformance/xvalkit.mts';

const T = { timeout: 60_000 };

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'd3a-stepcall-'));
  process.on('exit', () => rmSync(d, { recursive: true, force: true }));
  return d;
}

function body(...extra: string[]): string {
  let b = '';
  for (const s of [...bodySectionsOf(LangZhCN), ...extra]) b += '## ' + s + '\n\ntext\n\n';
  return b;
}

// ---- stepcall_test.go -------------------------------------------------------

test('TestLedgerAppendReadSkipsATornLine', T, async () => {
  const dir = tempDir();
  const first = await append(dir, { kind: KindCall, step: 'build', spawn: 1, verb: VerbHandoff });
  assert.equal(first.seq, 1);
  assert.notEqual(first.at, '');
  appendFileSync(path(dir), '{"seq":2,"kind":"res'); // a crash mid-append
  const second = await append(dir, { kind: KindResult, step: 'build', spawn: 1, verb: VerbHandoff, call: 1, outcome: OutcomeOK, handoff: { status: StatusDone } });
  assert.equal(second.seq, 2);
  const lines = await read(dir);
  assert.equal(lines.length, 2);
  assert.ok(lines[1]!.handoff);
  const h = handoffOf(lines, 'build', 1);
  assert.equal(h?.handoff?.status, StatusDone);
  assert.equal(handoffOf(lines, 'build', 2), null, "another dispatch's hand-off was answered");
  assert.equal(stepHandoffs(lines, 'review').length, 0, "another dispatch's hand-off was answered");
});

test('TestCheckBody', T, () => {
  assert.equal(checkBody(body(), false, LangZhCN), null, 'the template');
  assert.equal(checkBody(body().replace('## 结论', '### 结论：通过'), false, LangZhCN), null, 'a heading carrying more after the name');
  const cases: Record<string, { body: string; reentry: boolean; want: string }> = {
    'a section missing': { body: body().replace('## 验证\n', '验证\n'), reentry: false, want: '验证' },
    'a name only prefixed': { body: body().replace('## 验证\n', '## 验证码\n'), reentry: false, want: '验证' },
    'a re-entry without it': { body: body(), reentry: true, want: reentrySectionOf(LangZhCN) },
    'over the bound': { body: body() + '字'.repeat(6000), reentry: false, want: 'over the 6000 bound' },
    empty: { body: '  \n', reentry: false, want: 'empty' },
    // Go's "\xff": a TS string cannot hold a byte; a lone surrogate is what no UTF-8 can carry
    'not UTF-8': { body: body() + '\ud800', reentry: false, want: 'UTF-8' },
    'a section only in prose': { body: body().replace('## 做了什么', '做了什么'), reentry: false, want: '做了什么' },
  };
  for (const [name, c] of Object.entries(cases)) {
    const err = checkBody(c.body, c.reentry, LangZhCN);
    assert.ok(err && err.message.includes(c.want), `${name}: ${err?.message}, want ${c.want}`);
  }
  assert.equal(checkBody(body(reentrySectionOf(LangZhCN)), true, LangZhCN), null, 'a re-entry with it');
  let exact = body();
  exact += '字'.repeat(6000 - [...exact].length);
  assert.equal(checkBody(exact, false, LangZhCN), null, 'a body of exactly 6000 characters');
  const err = checkBody(exact + '字', false, LangZhCN);
  assert.ok(err?.message.includes('the body is 6001 characters, over the 6000 bound — put the detail into files and name their paths'), String(err));
});

test('TestRenderSectionQuotesTheOwnerVerbatim', T, () => {
  const msg: AskLine = { at: '2026-11-11T10:00:00Z', kind: AskKindMessage, by: 'owner', text: 'line one\n~~~ a fence\n| a pipe' };
  const s = renderSection(
    { call: 3, step: 'review', round: 2, spawn: 4, status: StatusRewind, to: 'build', perOwner: msg, language: LangZhCN, ownerMessages: [msg], repos: [{ repo: 'app', end: 'abc', stat: '起点未知' }] },
    body(),
  );
  for (const w of ['## review · 第 2 轮 · 派发 4 · rewind → build', '~~~~\nline one\n~~~ a fence\n| a pipe\n~~~~', '`app`: `（起点未知）` → `abc`', 'seq 3']) {
    assert.ok(s.includes(w), `the section lacks ${w}:\n${s}`);
  }
});

test('TestOpRefs', T, () => {
  const raw = (s: string) => new GoRawJSON(s);
  const op: Op = { verb: HubAttrs, target: 'key:A', name: 'integration', value: raw('{"state":"landed","fix_tickets":["key:B","wi_x","key:A"]}') };
  assert.equal(keyRefs(op).join(','), 'A,B');
  const r = resolveRefs(op, new Map([['A', 'p#1'], ['B', 'p#2']]));
  assert.equal(r.target, 'p#1');
  assert.equal(r.value?.text, '{"fix_tickets":["p#2","wi_x","p#1"],"state":"landed"}');
  assert.ok(op.value!.text.includes('key:B'), 'resolveRefs changed the op it was given');
  assert.throws(() => resolveRefs(op, new Map([['A', 'p#1']])), /B/);
  // a wrap attr's value is the wrap's, never resolved
  const wrap: Op = { verb: HubWrapAttrs, name: 'landing', value: raw('{"t":"key:A"}') };
  assert.equal(keyRefs(wrap).length, 0);
  const good: Op[] = [
    { verb: HubAttrs, target: 'x', name: 'integration', value: raw('null') },
    { verb: HubAttrs, target: 'x', name: 'integration', value: raw('{}'), if: { 'integration.state': 'landed', 'a_1.0': null } },
  ];
  for (const g of good) assert.equal(checkOp(g), null, `checkOp refused ${JSON.stringify(g)}`);
  const bad: Op[] = [
    { verb: HubFile, lane: 'l', goal: 'g', content: 'c' },
    { verb: HubAttrs, name: 'integration', value: raw('{}') }, // no target
    { verb: HubAttrs, target: 'x', value: raw('{}') }, // no key
    { verb: HubAttrs, target: 'x', name: 'Integration', value: raw('{}') }, // a malformed key
    { verb: HubAttrs, target: 'x', name: 'integration' }, // no value
    { verb: HubAttrs, target: 'x', name: 'integration', value: raw('{') }, // not JSON
    { verb: HubAttrs, target: 'x', name: 'integration', value: raw('{}'), if: { 'a..b': 'x' } }, // a malformed path
    { verb: HubAttrs, target: 'x', name: 'integration', value: raw('{}'), if: { State: 'landed' } }, // upper case
    { verb: HubWrapAttrs, name: 'Bad Name', value: raw('{}') },
    { verb: 'move', target: 'x' },
    { verb: 'clear-hold', target: 'x' },
    { verb: HubGet },
  ];
  for (const b of bad) assert.notEqual(checkOp(b), null, `checkOp accepted ${JSON.stringify(b)}`);
});

test('TestOpFileRelations: a file names its edges; a key:<K> work item is a reference resolved when the write is made', T, () => {
  const file = (relations: Op['relations']): Op => ({ verb: HubFile, key: 'B', lane: 'l', goal: 'g', content: 'c', relations });
  const op = file([{ kind: 'fixes', from: 'wi_culprit' }, { kind: 'follows_up', from: 'key:A' }]);
  assert.equal(checkOp(op), null);
  assert.deepEqual(keyRefs(op), ['A']);
  const r = resolveRefs(op, new Map([['A', 'p#9']]));
  assert.deepEqual(r.relations, [{ kind: 'fixes', from: 'wi_culprit' }, { kind: 'follows_up', from: 'p#9' }]);
  assert.equal(op.relations![1]!.from, 'key:A', 'resolveRefs changed the op it was given');
  assert.throws(() => resolveRefs(op, new Map()), /A/);
  assert.match(checkOp(file([{ kind: 'duplicates', from: 'wi_x' }]))?.message ?? '', /is not KIND:ID with KIND one of blocks, supersedes, related, fixes, follows_up/);
  assert.match(checkOp(file([{ kind: 'fixes', from: ' ' }]))?.message ?? '', /is not KIND:ID/);
});

// ---- usage_test.go ----------------------------------------------------------

function writeUsageFixture(...lines: string[]): string {
  const p = join(tempDir(), 'session.jsonl');
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

test('TestUsageSummaryPiAndClaude', T, async () => {
  const pi = writeUsageFixture('{"type":"message","message":{"role":"assistant","usage":{"input":10,"cacheRead":3,"cacheWrite":2,"output":4}}}');
  const claude = writeUsageFixture('{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":5,"cache_read_input_tokens":7,"cache_creation_input_tokens":2,"output_tokens":3}}}');
  const got = await readUsage([pi, claude], true);
  assert.deepEqual(got, { input: 15, cacheRead: 10, cacheWrite: 4, output: 7, contextPeak: 15, known: true, includesSubagents: true });
});

test('TestUsageSummaryClaudeDeduplicatesMessageID', T, async () => {
  const p = writeUsageFixture(
    '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"cache_read_input_tokens":20,"cache_creation_input_tokens":3,"output_tokens":4}}}',
    '{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":10,"cache_read_input_tokens":20,"cache_creation_input_tokens":3,"output_tokens":4}}}',
    '{"type":"assistant","message":{"id":"m2","usage":{"input_tokens":2,"cache_read_input_tokens":1,"cache_creation_input_tokens":0,"output_tokens":1}}}',
  );
  const got = await readUsage([p], false);
  assert.deepEqual(got, { input: 12, cacheRead: 21, cacheWrite: 3, output: 5, contextPeak: 33, known: true, includesSubagents: false });
});

test('TestUsageSummaryUnknown', T, async () => {
  let got = await readUsage([join(tempDir(), 'missing.jsonl')], true);
  assert.equal(got.known, false, 'missing usage must be unknown');
  const empty = writeUsageFixture('{"type":"assistant","message":{"id":"empty","usage":{}}}');
  got = await readUsage([empty], false);
  assert.equal(got.known, false, 'empty usage must be unknown');
});

test('TestUsageSummaryReadsLongSessionLine', T, async () => {
  const p = writeUsageFixture(
    '{"type":"assistant","message":{"id":"before","usage":{"input_tokens":1,"output_tokens":2}}}',
    '{"type":"assistant","timestamp":"2026-01-01T00:01:00Z","message":{"id":"long","usage":{"input_tokens":3,"output_tokens":4}},"padding":"' + 'x'.repeat(70 << 10) + '"}',
    '{"type":"assistant","message":{"id":"after","usage":{"input_tokens":5,"output_tokens":6}}}',
  );
  const got = await readUsage([p], false);
  assert.ok(got.known);
  assert.equal(got.input, 9);
  assert.equal(got.output, 12);
});

test('TestUsageSummaryFiltersResumeToCurrentDispatch', T, async () => {
  const p = writeUsageFixture(
    '{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"id":"old","usage":{"input_tokens":10,"cache_read_input_tokens":1,"cache_creation_input_tokens":2,"output_tokens":3}}}',
    '{"type":"assistant","timestamp":"2026-01-01T00:01:00Z","message":{"id":"new","usage":{"input_tokens":20,"cache_read_input_tokens":2,"cache_creation_input_tokens":4,"output_tokens":5}}}',
  );
  const got = await readUsage([p], false, '2026-01-01T00:01:00Z');
  assert.deepEqual(got, { input: 20, cacheRead: 2, cacheWrite: 4, output: 5, contextPeak: 26, known: true, includesSubagents: false });
});

const zhBody = '### 结论\nx\n### 这一步要回答什么\nx\n### 做了什么\nx\n### 关键决定和理由\nx\n### 验证\nx\n### 发现的问题和风险\nnone\n### 给下游与未决\nnone';

test('TestRenderSectionUsageScope', T, () => {
  const h: Header = {
    step: 'build', round: 1, spawn: 1, status: StatusDone, language: LangZhCN,
    usage: { known: true, input: 12, cacheRead: 3, cacheWrite: 4, output: 5, contextPeak: 19, includesSubagents: true },
  };
  const s = renderSection(h, zhBody.replace('x\n### 这一步', '通过\n### 这一步'));
  assert.ok(s.includes('| Token 用量 | 输入 12，缓存读 3，缓存写 4，输出 5，上下文峰值 19 |') && s.includes('| 子 agent 用量 | 包含 |'), s);
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, contextPeak: 0 };
  const unknown = renderSection({ language: LangZhCN, usage: { ...zero, known: false, includesSubagents: false } }, zhBody);
  assert.ok(unknown.includes('| Token 用量 | 未知 |') && !unknown.includes('输入 0'), unknown);
  const without = renderSection({ language: LangZhCN, usage: { ...zero, known: true, includesSubagents: false } }, zhBody);
  assert.ok(without.includes('| 子 agent 用量 | 不包含 |'), without);
  const english = renderSection(
    { language: LangEN, usage: { known: true, input: 12, cacheRead: 3, cacheWrite: 4, output: 5, contextPeak: 19, includesSubagents: false } },
    '### Conclusion\nx\n### The question this step answers\nx\n### What was done\nx\n### Decisions and why\nx\n### Verification\nx\n### Problems and risks found\nnone\n### For downstream, and what is open\nnone',
  );
  assert.ok(english.includes('| Token usage | input 12, cache read 3, cache write 4, output 5, context peak 19 |') && english.includes('| Sub-agent usage | excluded |'), english);
});

// ---- usage_scan_error_test.go -----------------------------------------------

function fdTargets(): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of readdirSync('/proc/self/fd')) {
    const n = Number(e);
    if (!Number.isInteger(n)) continue;
    try {
      out.set(n, readlinkSync(join('/proc/self/fd', e)));
    } catch {
      // closed between the listing and the readlink
    }
  }
  return out;
}

test('TestUsageScanErrorClosesEveryFile', { timeout: 120_000, skip: process.platform === 'linux' ? false : 'no /proc/self/fd' }, async () => {
  const poisoned = join(tempDir(), 'poisoned.jsonl');
  writeFileSync(poisoned, 'x'.repeat((16 << 20) + 1) + '\n');
  const valid = writeUsageFixture('{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":5,"output_tokens":3}}}');
  // the scan error still discards everything: a valid file before the poisoned one does not survive it
  const got = await readUsage([valid, poisoned], false);
  assert.equal(got.known, false, 'a scan error must keep the summary unknown');
  const before = fdTargets();
  await readUsage([poisoned], false);
  const after = fdTargets();
  for (const [fd, target] of after) {
    if (before.has(fd)) continue;
    assert.ok(!target.endsWith('poisoned.jsonl'), `fd ${fd} to ${target} survived readUsage: the scan-error path does not close the file`);
  }
});

// ---- w501_body_language_test.go ---------------------------------------------

const w501Headings: Record<string, { seven: string[]; reentry: string }> = {
  [LangEN]: { seven: ['Conclusion', 'The question this step answers', 'What was done', 'Decisions and why', 'Verification', 'Problems and risks found', 'For downstream, and what is open'], reentry: 'Reply to the previous round' },
  [LangZhCN]: { seven: ['结论', '这一步要回答什么', '做了什么', '关键决定和理由', '验证', '发现的问题和风险', '给下游与未决'], reentry: '回应上一轮' },
};

function w501Body(...headings: string[]): string {
  return headings.map((h) => '### ' + h + '\n\ntext\n\n').join('');
}

test('TestW501CheckBodyPerLanguage', T, () => {
  for (const [lang, want] of Object.entries(w501Headings)) {
    const other = lang === LangZhCN ? LangEN : LangZhCN;
    assert.deepEqual(bodySectionsOf(lang), want.seven, `${lang}: bodySectionsOf`);
    assert.equal(reentrySectionOf(lang), want.reentry, `${lang}: reentrySectionOf`);
    assert.equal(checkBody(w501Body(...want.seven), false, lang), null, `${lang}: its seven headings`);
    for (const [i, h] of want.seven.entries()) {
      const rest = [...want.seven.slice(0, i), ...want.seven.slice(i + 1)];
      const err = checkBody(w501Body(...rest), false, lang);
      assert.ok(err?.message.includes(h), `${lang}: a body without ${h} = ${err}`);
    }
    const theirs = w501Headings[other]!;
    let err = checkBody(w501Body(...theirs.seven), false, lang);
    assert.ok(err?.message.includes(want.seven[0]!), `${lang}: the ${other} body = ${err}`);
    err = checkBody(w501Body(theirs.reentry, ...want.seven), true, lang);
    assert.ok(err?.message.includes(want.reentry), `${lang}: a re-entry under the ${other} heading = ${err}`);
    assert.equal(checkBody(w501Body(want.reentry, ...want.seven), true, lang), null, `${lang}: a re-entry under its own heading`);
  }
  // an absent or unknown language is the default's
  assert.equal(checkBody(w501Body(...w501Headings[DefaultLanguage]!.seven), false, ''), null);
});

test('TestW501TemplateCarriesBothLanguages', T, () => {
  const shared = join(repoRoot, 'workflows', '_shared');
  const headings = new Set(headingNames(readFileSync(join(shared, 'handoff.md'), 'utf8')));
  for (const [lang, want] of Object.entries(w501Headings)) {
    for (const h of [want.reentry, ...want.seven]) assert.ok(headings.has(h), `_shared/handoff.md: no heading line ${h} (${lang})`);
  }
  const header = readFileSync(join(shared, 'step-header.md'), 'utf8');
  for (const lang of [LangEN, LangZhCN]) {
    const l = labelsOf(lang);
    let b = l.body.split(' ')[0]!;
    b = b.split('（')[0]!;
    for (const marker of [b, l.rewind, w501Headings[lang]!.reentry]) {
      assert.ok(header.includes(marker), `_shared/step-header.md: does not name the ${lang} stamp marker ${marker}`);
    }
  }
});

// ---- w501_stamp_language_test.go --------------------------------------------

function w501CJK(s: string): string {
  for (const r of s) {
    const c = r.codePointAt(0)!;
    if (/\p{Script=Han}/u.test(r) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) return r;
  }
  return '';
}

function w501LabelFragments(lang: string, other: string): string[] {
  const a = labelsOf(lang);
  const b = labelsOf(other);
  const out: string[] = [];
  for (const k of Object.keys(a) as (keyof Labels)[]) {
    const v = a[k];
    if (v === b[k]) continue;
    for (const f of v.split(/%[a-z]/)) if (/\p{L}/u.test(f)) out.push(f);
  }
  return out;
}

test('TestW501SectionStampLanguage', T, () => {
  const msg: AskLine = { at: '2026-11-11T10:00:00Z', kind: AskKindMessage, by: 'owner', text: 'go ahead' };
  const h: Header = {
    call: 7, step: 'review', round: 2, spawn: 3, startedAt: '2026-11-11T09:00:00Z', endedAt: '2026-11-11T09:30:00Z',
    duration: '30m0s', model: 'pi:test/m1', status: StatusRewind, to: 'build', reason: 'the gate is red',
    events: ['2026-11-11T09:10:00Z infra_failure/model_error (pi:old): boom'],
    ownerMessages: [msg], perOwner: msg,
    repos: [{ repo: 'app', end: 'abc' }, { repo: 'lib', start: 'aaa', end: 'bbb', stat: '1 file changed' }],
    evidence: ['artifacts/test-result.json'],
  };
  const b = '## Body text\n\nwritten by the step.\n';
  const n = w501LabelFragments(LangEN, LangZhCN).length;
  assert.ok(n >= 30, `the en label table carries ${n} labels differing from zh-CN's`);
  const en = renderSection({ ...h, language: LangEN }, b);
  const at = en.indexOf(b);
  assert.ok(at >= 0, `en: the body is not verbatim:\n${en}`);
  const header = en.slice(0, at);
  assert.equal(w501CJK(header), '', `en: the header carries a CJK character:\n${header}`);
  for (const w of ['## review · round 2 · dispatch 3 · rewind → build', '### Body (written by the step)', 'seq 7']) assert.ok(en.includes(w), `en: the section lacks ${w}`);
  const zh = renderSection({ ...h, language: LangZhCN }, b);
  for (const f of w501LabelFragments(LangEN, LangZhCN)) assert.ok(!zh.includes(f), `zh-CN: the section carries the en label ${f}:\n${zh}`);
  for (const w of ['## review · 第 2 轮 · 派发 3 · rewind → build', '### 正文（step 撰写）']) assert.ok(zh.includes(w), `zh-CN: the section lacks ${w}`);
  // an unknown or absent language reads en
  assert.equal(renderSection({ ...h, language: '' }, b), en);
});
