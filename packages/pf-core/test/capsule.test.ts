// capsule: conformance/tables/capsule-vectors.json (written by Go, see
// conformance/go/capsulevec) replayed through the TS port — each record type
// decodes what Go decodes and writes back Go's bytes; asks.jsonl, the step
// overlay record and the spawn journal are written and read as Go does —
// plus Go's own subagent-directory test, ported.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decode, marshal, marshalIndent, go, type GoType } from '../src/contract/index.ts';
import * as capsule from '../src/capsule/index.ts';
import * as gostd from '../src/gostd/index.ts';
import { repoRoot } from '../scripts/gen-contract.ts';

const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'capsule-vectors.json'), 'utf8'));
const b64 = (s: string) => Buffer.from(s, 'base64');

const tmpRoots: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'pf-core-capsule-'));
  tmpRoots.push(d);
  return d;
}
test.after(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

function put(dir: string, rel: string, content: Buffer): void {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

const TYPES: Record<string, GoType<any>> = {
  Execution: capsule.Execution,
  Identity: capsule.Identity,
  WorkItemDoc: capsule.WorkItemDoc,
  AskLine: capsule.AskLine,
  StepOverrides: capsule.StepOverrides,
  SpawnJournalEntry: capsule.SpawnJournalEntry,
  EpicChildren: capsule.EpicChildren,
  EpicResume: capsule.EpicResume,
};

test('capsule: constants are Go’s', () => {
  const got: Record<string, unknown> = {};
  // MaxGitRequestBodyBytes is the AIHub git proxy's cap alone: nothing in TS reads it
  const { MaxGitRequestBodyBytes: _hubOnly, ...want } = file.constants;
  for (const k of Object.keys(want)) got[k] = (capsule as Record<string, unknown>)[k];
  assert.deepEqual(got, want);
});

test('capsule: every record type decodes and re-encodes as Go does', () => {
  assert.ok(file.codec.length >= 40);
  for (const v of file.codec) {
    const t = TYPES[v.type];
    assert.ok(t, v.type);
    let value: unknown;
    let err = false;
    try {
      value = decode(t, v.in);
    } catch {
      err = true;
    }
    assert.equal(err, v.err, `${v.type} ${v.in}: decode error`);
    if (err) continue;
    assert.equal(marshal(t, value), v.compact, `${v.type} ${v.in}: compact`);
    assert.equal(marshalIndent(t, value, '', '  '), v.indent, `${v.type} ${v.in}: indent`);
  }
});

test('capsule: appendAsk writes Go’s bytes (torn lines, refusals)', async () => {
  for (const v of file.asks_append) {
    const dir = tmp();
    if (v.initial_b64 !== null) put(dir, capsule.AsksJSONL, b64(v.initial_b64));
    const errs: boolean[] = [];
    for (const l of v.lines) {
      try {
        await capsule.appendAsk(dir, decode(capsule.AskLine, l));
        errs.push(false);
      } catch {
        errs.push(true);
      }
    }
    assert.deepEqual(errs, v.errs, v.name);
    const p = join(dir, capsule.AsksJSONL);
    if (v.final_b64 === null) assert.ok(!existsSync(p), `${v.name}: a file was created`);
    else {
      assert.equal(readFileSync(p).toString('base64'), v.final_b64, v.name);
      assert.equal(statSync(p).mode & 0o777, 0o644, `${v.name}: file mode`);
      assert.equal(statSync(dirname(p)).mode & 0o777, 0o755, `${v.name}: dir mode`);
    }
  }
});

test('capsule: readAsks reads what Go reads (torn, foreign, padded, the line bound)', async () => {
  for (const v of file.asks_read) {
    const dir = tmp();
    if (v.content_b64 !== null) {
      let content = b64(v.content_b64);
      if (v.long) content = Buffer.from(content.toString('latin1').replaceAll('@LONG@', 'x'.repeat(v.long)), 'latin1');
      put(dir, capsule.AsksJSONL, content);
    }
    let lines: capsule.AskLine[];
    let err = false;
    try {
      lines = await capsule.readAsks(dir);
    } catch (e) {
      err = true;
      assert.ok(e instanceof capsule.AsksReadError, `${v.name}: ${e}`);
      lines = e.lines;
    }
    assert.equal(err, v.err, `${v.name}: error`);
    const shown = lines.map((l) => ((l.text ?? '').length > 1000 ? { ...l, text: '@LONG@' } : l));
    assert.equal(marshal(go.slice(capsule.AskLine), shown.length ? shown : null), v.lines, v.name);
  }
});

const lineList = (s: string): capsule.AskLine[] => decode(go.slice(capsule.AskLine), s) ?? [];

test('capsule: openAsk and undelivered answer Go’s lines', () => {
  for (const v of file.open_ask) {
    assert.equal(marshal(go.ptr(capsule.AskLine), capsule.openAsk(lineList(v.lines), v.step, v.spawn)), v.want, `openAsk ${v.lines} ${v.step} ${v.spawn}`);
  }
  for (const v of file.undelivered) {
    const got = capsule.undelivered(lineList(v.lines), v.step);
    assert.equal(marshal(go.slice(capsule.AskLine), got.length ? got : null), v.want, `undelivered ${v.lines} ${v.step}`);
  }
});

test('capsule: currentDispatch', () => {
  for (const v of file.current_dispatch) {
    const ex = decode(go.ptr(capsule.Execution), v.execution);
    const got = capsule.currentDispatch(ex);
    assert.deepEqual(got ? { step: got.step, spawn: Number(got.spawn), ok: true } : { step: '', spawn: 0, ok: false }, { step: v.step, spawn: v.spawn, ok: v.ok }, v.execution);
  }
});

test('capsule: awaitingSince takes the stamps time.Parse(RFC3339Nano) takes', () => {
  for (const v of file.awaiting_since) {
    const got = capsule.awaitingSince(lineList(v.lines), v.step, v.spawn, v.ask_at, BigInt(v.now_ns));
    assert.equal(got === null ? '' : gostd.formatRFC3339NanoUTC(got), v.ok ? v.at : '', v.lines);
  }
});

test('capsule: readStepOverrides and overlaySkips agree with Go', async () => {
  for (const v of file.overrides_read) {
    const dir = tmp();
    if (v.content_b64 !== null) put(dir, capsule.StepOverridesJSON, b64(v.content_b64));
    let ov: capsule.StepOverrides | undefined;
    try {
      ov = await capsule.readStepOverrides(dir);
    } catch (e) {
      assert.ok(v.err, `${v.name}: ${e}`);
      assert.match(String(e), /step-overrides\.json/);
      continue;
    }
    assert.ok(!v.err, `${v.name}: read`);
    assert.equal(marshalIndent(capsule.StepOverrides, ov, '', '  '), v.indent, v.name);
    assert.equal(marshal(go.slice(go.string), capsule.overlaySkips(ov).length ? capsule.overlaySkips(ov) : null), v.skips, v.name);
  }
});

test('capsule: writeStepOverrides writes Go’s bytes and drops empty entries', async () => {
  for (const v of file.overrides_write) {
    const dir = tmp();
    const ov = decode(capsule.StepOverrides, v.in);
    await capsule.writeStepOverrides(dir, ov);
    const p = join(dir, capsule.StepOverridesJSON);
    assert.equal(readFileSync(p).toString('base64'), v.out_b64, v.in);
    assert.equal(statSync(p).mode & 0o777, 0o644);
  }
});

test('capsule: the spawn journal reads as Go reads it', async () => {
  for (const v of file.spawn_journal) {
    const dir = tmp();
    if (v.content_b64 !== null) put(dir, join(capsule.DirRuntimeState, capsule.SpawnJournalFile), b64(v.content_b64));
    const entries = await capsule.readSpawnJournal(dir);
    assert.equal(marshal(go.slice(capsule.SpawnJournalEntry), entries.length ? entries : null), v.entries, v.name);
    assert.equal(await capsule.spawnJournalMaxN(dir), v.max_n, v.name);
    for (const q of v.langs) assert.equal(await capsule.dispatchLanguage(dir, q.step, q.n), q.want, `${v.name} ${q.step} ${q.n}`);
    for (const q of v.is_language ?? []) assert.equal(capsule.isLanguage(q.v), q.want, q.v);
  }
});

test('capsule: subagentDir', () => {
  for (const v of file.subagent_dir) assert.equal(capsule.subagentDir(v.transcript), v.want, v.transcript);
});

// ---- Go's subagents_test.go TestEnsureSubagentDir, ported -------------------

test('capsule: ensureSubagentDir creates only inside the capsule’s session/', async () => {
  const capDir = tmp();
  const sess = join(capDir, capsule.DirSession);
  mkdirSync(sess, { recursive: true });
  const dir = await capsule.ensureSubagentDir(capDir, join(sess, 'session-a.jsonl'));
  assert.equal(dir, join(sess, 'session-a', capsule.DirSubagents));
  assert.ok(statSync(dir!).isDirectory());
  assert.equal(await capsule.ensureSubagentDir(capDir, join(sess, 'session-a.jsonl')), dir, 'an existing directory is answered again');

  const outside = tmp();
  for (const [name, transcript] of Object.entries({
    'outside the capsule': join(outside, 'session-x.jsonl'),
    'capsule root, not session/': join(capDir, 'session-x.jsonl'),
    'a nested session path': join(sess, 'deep', 'session-x.jsonl'),
    'not a jsonl': join(sess, 'session-x.json'),
    'an empty stem': join(sess, '.jsonl'),
    'a relative path': 'session/session-x.jsonl',
  })) {
    assert.equal(await capsule.ensureSubagentDir(capDir, transcript), null, name);
  }
  symlinkSync(outside, join(sess, 'session-b'));
  assert.equal(await capsule.ensureSubagentDir(capDir, join(sess, 'session-b.jsonl')), null, 'a symlinked stem was followed');
  assert.ok(!existsSync(join(outside, capsule.DirSubagents)), 'a directory was created outside the capsule');
  mkdirSync(join(sess, 'session-c'), { recursive: true });
  symlinkSync(outside, join(sess, 'session-c', capsule.DirSubagents));
  assert.equal(await capsule.ensureSubagentDir(capDir, join(sess, 'session-c.jsonl')), null, 'a symlinked subagents dir was followed');
});

test('capsule: openAskOf reads the current dispatch’s open ask', async () => {
  const dir = tmp();
  const ex = decode(capsule.Execution, '{"workflow_status":"running","current_step":"build","steps":{"build":{"status":"in_progress","dispatch":2}}}');
  assert.equal(await capsule.openAskOf(dir, ex), null);
  await capsule.appendAsk(dir, { at: 'a1', step: 'build', spawn: 2, kind: capsule.AskKindAsk, text: 'q' });
  assert.equal((await capsule.openAskOf(dir, ex))?.at, 'a1');
  await capsule.appendAsk(dir, { at: 'r1', step: 'build', kind: capsule.AskKindReply, ask_at: 'a1' });
  assert.equal(await capsule.openAskOf(dir, ex), null);
  assert.equal(await capsule.openAskOf(dir, null), null);
});
