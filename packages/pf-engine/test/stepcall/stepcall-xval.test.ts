// The rest of stepcall against the Go oracle (polyforge#286 dev.29 D3a):
// the hand-off section (renderSection, byte for byte), the body check (the
// error text), the pending-write shapes (checkOp, keyRefs, resolveRefs),
// the usage summary of generated transcripts, the waivers of a ledger and
// its ask record, the hand-off document appends (Go and TS append the same
// sections; the files are byte-identical) and the label tables. Every
// fixture is seeded; the answers are conformance/go/d3axval's with the oracle
// copy (conformance/go/oracle/stepcall), frozen in
// conformance/tables/d3a-stepcall-vectors.json (frozengo.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, go, marshal } from '../../../contract/index.ts';
import { AsksJSONL } from '../../../execution/src/capsule/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import {
  Op, Waiver, appendHandoff, bodySectionsOf, checkBody, checkOp, handoffPath, keyRefs, labelsOf, read, readUsage, reentrySectionOf,
  renderSection, resolveRefs, waivers, type Header,
} from '@polyforge/pf-engine/stepcall';
import { readAsks } from '../../../execution/src/capsule/index.ts';
import { checkAny, normalizeDecoded } from '../../../session/src/sessionjsonl/goio.ts';
import { Gen, NUMBERS, STRINGS, b64, bytes, genOp, goTable, js, member, unb64 } from '../../../../conformance/xvalkit.mts';

/** Go's answers, frozen (frozengo.ts). */
const runGo = goTable('d3a-stepcall-vectors.json');

const LANGS = ['en', 'zh-CN', '', 'fr'];
/** Strings a Header may carry (decoded strings: no invalid bytes, which Go's decoder already made U+FFFD). */
const HSTR = STRINGS.filter((s) => !s.includes('@@')).concat(['a|b|c', '`tick`', 'trail\n\n', '~~~ fence ~~~~', '%d %s %%']);

function opDecode(raw: Buffer): Op {
  const op = decode(Op, gostd.decodeGoString(raw));
  checkAny(op?.if);
  return normalizeDecoded(op);
}

function genHeader(g: Gen): { json: string; h: Header } {
  const int = () => g.pick(['0', '1', '2', '7', '9007199254740993', '-3']);
  const ask = () => {
    const a = { at: g.pick(['2026-11-11T10:00:00Z', '', 't']), kind: g.pick(['message', 'reply', '']), by: g.pick(['owner', '', 'u_x']), text: g.pick(HSTR) + g.pick(['', '\n~~~\n', '\n~~~~~ deep', '\n\n']) };
    return a;
  };
  const m: string[] = [];
  const h: Header = {};
  const set = (k: keyof Header, raw: string, v: unknown) => {
    m.push(member(k, raw));
    (h as Record<string, unknown>)[k] = v;
  };
  for (const k of ['call', 'round', 'spawn'] as const) if (g.chance(0.85)) { const v = int(); set(k, v, BigInt(v)); }
  for (const k of ['step', 'startedAt', 'endedAt', 'duration', 'model', 'reason'] as const) if (g.chance(0.7)) { const v = g.pick(HSTR); set(k, js(v), v); }
  if (g.chance(0.9)) { const v = g.pick(['done', 'fail', 'blocked', 'cancel', 'waive', 'rewind', 'rewind', '']); set('status', js(v), v); }
  if (g.chance(0.6)) { const v = g.pick(['build', '', 'x|y']); set('to', js(v), v); }
  if (g.chance(0.5)) { const v = Array.from({ length: g.int(3) }, () => g.pick(HSTR)); set('events', JSON.stringify(v), v); }
  if (g.chance(0.6)) { const v = Array.from({ length: g.int(3) }, ask); set('ownerMessages', JSON.stringify(v), v); }
  if (g.chance(0.4)) { const v = ask(); set('perOwner', JSON.stringify(v), v); }
  if (g.chance(0.6)) {
    const v = Array.from({ length: g.int(3) }, () => ({ repo: g.pick(['app', 'lib', 'a|b']), start: g.pick(['', 'aaa']), end: g.pick(['bbb', '']), stat: g.pick(['', '1 file changed', '起点未知']) }));
    set('repos', JSON.stringify(v), v);
  }
  if (g.chance(0.5)) { const v = Array.from({ length: g.int(3) }, () => g.pick(HSTR)); set('evidence', JSON.stringify(v), v); }
  if (g.chance(0.9)) { const v = g.pick(LANGS); set('language', js(v), v); }
  if (g.chance(0.8)) {
    const n = () => g.pick(['0', '12', '3', '4611686018427387904', '1']);
    const u = { input: n(), cacheRead: n(), cacheWrite: n(), output: n(), contextPeak: n(), known: g.chance(0.6), includesSubagents: g.chance(0.5) };
    m.push(member('usage', `{"input":${u.input},"cacheRead":${u.cacheRead},"cacheWrite":${u.cacheWrite},"output":${u.output},"contextPeak":${u.contextPeak},"known":${u.known},"includesSubagents":${u.includesSubagents}}`));
    h.usage = { input: BigInt(u.input), cacheRead: BigInt(u.cacheRead), cacheWrite: BigInt(u.cacheWrite), output: BigInt(u.output), contextPeak: BigInt(u.contextPeak), known: u.known, includesSubagents: u.includesSubagents };
  }
  return { json: `{${m.join(',')}}`, h };
}

function genBody(g: Gen, lang = g.pick(['en', 'zh-CN'])): string {
  const secs = [...bodySectionsOf(lang)];
  if (g.chance(0.5)) secs.push(reentrySectionOf(g.chance(0.8) ? lang : lang === 'en' ? 'zh-CN' : 'en'));
  let b = g.chance(0.1) ? g.pick(['', '  \n', '\u0085 ', '\t']) : '';
  for (const s of secs) {
    if (g.chance(0.03)) continue;
    const lvl = '#'.repeat(g.chance(0.9) ? 1 + g.int(6) : 7);
    const lead = ' '.repeat(g.chance(0.9) ? g.int(4) : 4);
    const name = g.chance(0.12) ? s + g.pick(['：通过', ':ok', '码', 'x', ' - more', '（注）', '|', '—x', ' ', '\t']) : s;
    const tail = g.pick(['', '', ' ##', '\t#', '  ', '\r']);
    b += `${lead}${lvl}${g.chance(0.9) ? ' ' : g.pick(['\t', ''])}${name}${tail}${g.pick(['\n', '\r\n'])}\n${g.pick(HSTR)}\n\n`;
  }
  if (g.chance(0.1)) b += '字'.repeat(5500 + g.int(1000));
  if (g.chance(0.05)) b = g.pick(['', '   ', '\n\n']);
  return b;
}

test('stepcall xval: renderSection and checkBody equal the oracle byte for byte', { timeout: 600_000 }, () => {
  const g = new Gen(42);
  const headers = Array.from({ length: 150 }, () => genHeader(g));
  const checks = Array.from({ length: 150 }, () => {
    const lang = g.pick(LANGS);
    const bodyLang = g.chance(0.75) ? (lang === 'zh-CN' ? 'zh-CN' : 'en') : g.pick(['en', 'zh-CN']);
    return { body: genBody(g, bodyLang), reentry: g.chance(0.5), lang };
  });
  const ans = runGo([
    ...headers.map((h, i) => ({ op: 'render', header: b64(h.json), body: b64(checks[i]!.body) })),
    ...checks.map((c) => ({ op: 'check_body', body: b64(c.body), reentry: c.reentry, lang: c.lang })),
  ]);
  let refused = 0;
  for (const [i, h] of headers.entries()) {
    assert.ok(gostd.encodeGoString(renderSection(h.h, checks[i]!.body)).equals(unb64(ans[i]!.section)), `render ${i}: ${h.json}`);
  }
  for (const [i, c] of checks.entries()) {
    const err = checkBody(c.body, c.reentry, c.lang);
    assert.equal(err?.message ?? '', ans[headers.length + i]!.err, `checkBody ${i} (${c.lang}, reentry ${c.reentry}): ${JSON.stringify(c.body.slice(0, 200))}`);
    if (err) refused++;
  }
  assert.ok(refused > 15 && refused < 145, `the bodies exercise both answers (${refused} refused)`);
});

test('stepcall xval: checkOp, keyRefs and resolveRefs equal the oracle', { timeout: 600_000 }, () => {
  const g = new Gen(7);
  const good = (i: number): string => {
    const v = g.pick(['{"state":"landed","fix_tickets":["key:K1","wi_x","key:A"]}', '"key:K2"', '[{"a":"key:K1"},{"b":["key:A","x"]}]', '1.5', 'null', '{"z":"key:","k":"key:Z"}', `{"t":"<${'&'}>"}`]);
    switch (g.int(3)) {
      case 0:
        return `{"id":"${i}.1","verb":"file","key":${js(g.pick(['K1', 'K2', 'A']))},"lane":"develop","goal":"g","content":"c"}`;
      case 1:
        return `{"id":"${i}.1","verb":"attrs","target":${js(g.pick(['key:K1', 'key:A', 'wi_x', 'key:']))},"name":${js(g.pick(['integration', 'note', 'a_1']))},"value":${v},"if":{"integration.state":"landed","a_b.c1":${g.pick(NUMBERS)}}}`;
    }
    return `{"id":"${i}.1","verb":"wrap-attrs","name":"landing","value":${v}}`;
  };
  const ops = Array.from({ length: 600 }, (_, i) => bytes(g.chance(0.5) ? good(i) : genOp(g, `${i}.1`)));
  const refs = Array.from({ length: 600 }, () => {
    const r: Record<string, string> = {};
    for (const k of ['K1', 'K2', 'A']) if (g.chance(0.6)) r[k] = g.pick(['proj#10', '', '<ref&>']);
    return r;
  });
  const ans = runGo(ops.flatMap((o, i) => [
    { op: 'check_op', write_op: b64(o) },
    { op: 'key_refs', write_op: b64(o) },
    { op: 'resolve_refs', write_op: b64(o), refs: refs[i] },
  ]));
  let checked = 0;
  const seen = { refused: 0, ok: 0, refs: 0, resolveRefused: 0, decodeRefused: 0 };
  for (const [i, raw] of ops.entries()) {
    const [c, k, r] = [ans[3 * i]!, ans[3 * i + 1]!, ans[3 * i + 2]!];
    if (c.decode !== undefined) {
      assert.throws(() => opDecode(raw), `op ${i}: Go refused the JSON (${c.decode}), TS took it`);
      seen.decodeRefused++;
      continue;
    }
    const op = opDecode(raw);
    assert.equal(checkOp(op)?.message ?? '', c.err, `checkOp ${i}: ${raw}`);
    if (c.err) seen.refused++;
    else seen.ok++;
    if ((k.refs ?? []).length > 0) seen.refs++;
    assert.deepEqual([...keyRefs(op)].sort(), [...(k.refs ?? [])].sort(), `keyRefs ${i}`);
    try {
      const got = resolveRefs(op, new Map(Object.entries(refs[i]!)));
      assert.equal(r.err, undefined, `resolveRefs ${i}: Go refused (${r.err}), TS did not`);
      assert.ok(gostd.encodeGoString(marshal(Op, got)).equals(unb64(r.op)), `resolveRefs ${i}`);
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      const msg = (e as Error).message;
      assert.ok(r.err !== undefined, `resolveRefs ${i}: TS refused (${msg}), Go did not`);
      seen.resolveRefused++;
      if (msg.startsWith('the attrs value is unreadable: ')) assert.ok(r.err.startsWith('the attrs value is unreadable: '), r.err);
      else {
        const keys = (s: string) => s.replace(/^the write references /, '').replace(/, filed by no write made before it$/, '').split(', ').sort();
        assert.deepEqual(keys(msg), keys(r.err), `resolveRefs ${i}: the missing references`);
      }
    }
    checked++;
  }
  assert.ok(checked > 500, `${checked} ops compared`);
  for (const [k, v] of Object.entries(seen)) if (k !== 'decodeRefused') assert.ok(v > 20, `ops: ${k} ${v}`);
});

function genUsageLine(g: Gen): string {
  const ts = g.pick(['', '"2026-01-01T00:00:00Z"', '"2026-01-01T00:01:00Z"', '"2026-01-01T00:00:30.5+00:00"', '"garbage"', '"2025-12-31T23:59:59Z"', '5']);
  const n = () => g.pick(['0', '1', '7', '10', '9223372036854775807', '1.5', '-2', '"3"', 'null', '1e2']);
  const usage = g.chance(0.1) ? 'null' : `{${['input', 'output', 'cacheRead', 'cacheWrite', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'INPUT_TOKENS']
    .filter(() => g.chance(0.5)).map((k) => member(k, n())).join(',')}}`;
  const msg = g.chance(0.05) ? g.pick(['null', '"x"', '[]']) : `{${[g.chance(0.7) ? member('id', js(g.pick(['m1', 'm2', 'm3', '']))) : '', g.chance(0.9) ? member('usage', usage) : ''].filter(Boolean).join(',')}}`;
  const parts = [member('type', js(g.pick(['assistant', 'message', 'user', 'Assistant']))), ts ? member('timestamp', ts) : '', member('message', msg), g.chance(0.1) ? member('pad', '1e999') : ''];
  if (g.chance(0.05)) return g.pick(['', 'garbage', '{"type":"assistant"', '[1]', `{"type":"assistant","message":{"id":"${'é'}"}}`]);
  return `{${parts.filter(Boolean).join(',')}}`;
}

test('stepcall xval: readUsage equals the oracle on generated transcripts', { timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-usage-'));
  try {
    const g = new Gen(99);
    const cases = Array.from({ length: 120 }, (_, i) => {
      const files = Array.from({ length: 1 + g.int(3) }, (_, k) => {
        const p = join(root, `u${i}-${k}.jsonl`);
        if (g.chance(0.05)) return p + '.missing';
        const lines = Array.from({ length: g.int(12) }, () => genUsageLine(g));
        writeFileSync(p, lines.join(g.pick(['\n', '\r\n'])) + (g.chance(0.8) ? '\n' : ''));
        return p;
      });
      const start = g.pick([undefined, '2026-01-01T00:00:30Z', 'zzz', '']);
      return { files, includes: g.chance(0.5), start };
    });
    const ans = runGo(cases.map((c) => ({ op: 'usage', paths: c.files, includes: c.includes, ...(c.start === undefined ? {} : { start: c.start }) })));
    let known = 0;
    for (const [i, c] of cases.entries()) {
      const u = await readUsage(c.files, c.includes, c.start);
      const got = Object.fromEntries(Object.entries(u).map(([k, v]) => [k, typeof v === 'boolean' ? v : String(v)]));
      assert.deepEqual(got, ans[i], `usage ${i}: ${c.files.join(' ')}`);
      if (u.known) known++;
    }
    assert.ok(known > 20, `${known} summaries known`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stepcall xval: waivers, the hand-off document and the labels equal the oracle', { timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-waivers-'));
  const retiredReply = new Set<string>();
  try {
    const g = new Gen(5);
    const dirs: string[] = [];
    for (let i = 0; i < 40; i++) {
      const dir = join(root, `W${i}`);
      dirs.push(dir);
      mkdirSync(join(dir, 'runtime-state'), { recursive: true });
      const ats = ['2026-11-11T10:00:00Z', '2026-11-11T10:05:00Z', 't3'];
      // the kinds as the frozen answers were generated: reply and ask are an older record's lines now
      const asks = Array.from({ length: g.int(4) }, () =>
        JSON.stringify({ at: g.pick(ats), step: 'gate', kind: g.pick(['reply', 'message', 'ask', 'delivered']), text: g.pick(STRINGS.filter((s) => !s.includes('@@'))), by: g.pick(['owner', '']) }),
      );
      writeFileSync(join(dir, AsksJSONL), asks.join('\n') + '\n');
      const lines = Array.from({ length: 1 + g.int(4) }, (_, k) =>
        JSON.stringify({
          seq: k + 1, at: `2026-11-11T11:0${k}:00Z`, kind: g.pick(['result', 'result', 'call']), step: g.pick(['gate', 'review']), round: g.int(3), spawn: g.int(3),
          verb: g.pick(['handoff', 'handoff', 'ask']), outcome: g.pick(['ok', 'ok', 'refused']),
          handoff: { status: g.pick(['waive', 'waive', 'done']), per_owner: g.pick([...ats, 'missing']), reason: g.pick(['', 'the owner said so']) },
        }),
      );
      writeFileSync(join(dir, 'runtime-state', 'step-calls.jsonl'), lines.join('\n') + '\n');
      const kindsAt = (at: string): string[] => asks.map((l) => JSON.parse(l)).filter((a) => a.at === at).map((a) => a.kind);
      const cited = lines.map((l) => JSON.parse(l)).filter((l) => l.handoff.status === 'waive').map((l) => l.handoff.per_owner as string);
      if (cited.some((at) => kindsAt(at).includes('reply'))) retiredReply.add(dir);
    }
    const ans = runGo(dirs.map((dir) => ({ op: 'waivers', dir })));
    let some = 0;
    for (const [i, dir] of dirs.entries()) {
      // Go's answer may rest on a reply line, which no reader takes as the owner's word any more
      if (retiredReply.has(dir)) continue;
      try {
        const ws = waivers(await read(dir), await readAsks(dir));
        assert.equal(ans[i]!.err, '', `${dir}: Go refused (${ans[i]!.err})`);
        assert.ok(gostd.encodeGoString(ws.length === 0 ? 'null' : marshal(go.slice(Waiver), ws)).equals(unb64(ans[i]!.waivers)), `${dir}: waivers`);
        if (ws.length > 0) some++;
      } catch (e) {
        if (e instanceof assert.AssertionError) throw e;
        assert.equal((e as Error).message, ans[i]!.err, `${dir}: the refusal`);
      }
    }
    assert.ok(some > 3, `${some} ledgers carry waivers`);

    // the hand-off document: the same sections appended by each side
    const sections = Array.from({ length: 12 }, () => renderSection(genHeader(g).h, genBody(g)) + g.pick(['', `bad${'\udcff'}byte`]));
    const gdir = join(root, 'HG');
    const tdir = join(root, 'HT');
    const res = runGo(sections.map((s) => ({ op: 'append_handoff', dir: gdir, section: b64(gostd.encodeGoString(s)) })));
    for (const r of res) assert.equal(r.err, '');
    for (const s of sections) await appendHandoff(tdir, s);
    assert.ok(readFileSync(handoffPath(tdir)).equals(readFileSync(handoffPath(gdir))), 'the hand-off documents differ');

    // the label tables, field by field in Go's order
    for (const lang of LANGS) {
      const [a] = runGo([{ op: 'labels', lang }]);
      const l = labelsOf(lang) as unknown as Record<string, string>;
      const camel = (s: string) => s[0]!.toLowerCase() + s.slice(1);
      assert.deepEqual(Object.keys(l), a!.fields.map((f: [string, string]) => camel(f[0])), `${lang}: the label fields and their order`);
      for (const [name, v] of a!.fields as [string, string][]) assert.equal(l[camel(name)], v, `${lang}: ${name}`);
      assert.deepEqual(bodySectionsOf(lang), a!.sections);
      assert.equal(reentrySectionOf(lang), a!.reentry);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

