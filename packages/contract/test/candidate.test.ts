// carries: packages/contract/src/candidate.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { candidateHarnesses, candidateString, harnessEfforts, harnessFacts, isCandidateHarness, isCandidateParts, readCandidate } from '../src/candidate.ts';
import type { CandidateRead } from '../src/candidate.ts';

type Parts = { harness: string; model: string; effort: string } | null;
const doc = JSON.parse(readFileSync(new URL('../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
  efforts: { pi: string[]; claude: string[]; antigravity: string[]; codex: string[] };
  cases: { input: string; pf: Parts | { error: string }; butler: Parts; loose: Parts }[];
  parts: { value: unknown; valid: boolean }[];
};
const parts = (read: CandidateRead): Parts => read.ok ? { harness: read.harness, model: read.model, effort: read.effort } : null;

test('the effort sets are the shared cases\' own', { timeout: 5_000 }, () => {
  assert.deepEqual({ pi: [...harnessEfforts.pi], claude: [...harnessEfforts.claude], antigravity: [...harnessEfforts.antigravity],
    codex: [...harnessEfforts.codex] }, doc.efforts);
});

test('harness facts cover every closed id and every use', { timeout: 5_000 }, () => {
  assert.deepEqual([...candidateHarnesses], ['pi', 'claude', 'antigravity', 'codex']);
  for (const id of candidateHarnesses) {
    assert.equal(isCandidateHarness(id), true);
    assert.equal(harnessFacts[id].displayName.length > 0, true);
    assert.equal(Object.values(harnessFacts[id].uses).length, 4);
    if (id !== 'codex') assert.deepEqual([...harnessEfforts[id]], [...harnessFacts[id].efforts]);
  }
  assert.equal(isCandidateHarness('opencode'), false);
  assert.equal(harnessFacts.antigravity.install, 'agy');
  assert.deepEqual([harnessFacts.pi.account, harnessFacts.claude.account, harnessFacts.antigravity.account],
    [false, { signOut: true, ownerOnly: false, several: true }, { signOut: true, ownerOnly: true, several: true }]);
  assert.equal(harnessFacts.antigravity.uses.task, false);
  assert.deepEqual([harnessFacts.antigravity.features.fork, harnessFacts.antigravity.features.subagents, harnessFacts.antigravity.effortFlag],
    [false, false, null]);
  assert.deepEqual([...harnessEfforts.antigravity], []);
  assert.deepEqual([harnessFacts.codex.install, harnessFacts.codex.effortFlag], ['npm', null]);
  assert.deepEqual(harnessFacts.codex.account, { signOut: true, ownerOnly: false, several: true, ways: ['link', 'code', 'key'] });
});

test("ultra and persistent are a session's, not a candidate's", { timeout: 5_000 }, () => {
  const five = ['low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual([...harnessEfforts.codex], five);
  assert.deepEqual([...harnessFacts.codex.efforts], [...five, 'ultra', 'persistent']);
});

test('pf\'s reading, the butler\'s and the lenient one give each shared case its pinned parts', { timeout: 5_000 }, () => {
  assert.ok(doc.cases.length > 0);
  for (const { input, pf, butler, loose } of doc.cases) {
    const read = readCandidate(input);
    if (pf && 'error' in pf) assert.equal(read.ok, false, input);
    else {
      assert.deepEqual(parts(read), pf, input);
      assert.deepEqual(parts(readCandidate(candidateString(pf!))), pf, `${input}: the canonical spelling reads back the same`);
    }
    assert.deepEqual(parts(readCandidate(input, { efforts: 'harness', strict: false })), butler, input);
    assert.deepEqual(parts(readCandidate(input, { strict: false })), loose, input);
  }
});

test('parts are a candidate exactly when pf reads their spelling back as the same parts', { timeout: 5_000 }, () => {
  assert.ok(doc.parts.length > 0);
  for (const { value, valid } of doc.parts) assert.equal(isCandidateParts(value), valid, JSON.stringify(value));
});

test('a refusal names what was refused', { timeout: 5_000 }, () => {
  const refusal = (s: string) => { const read = readCandidate(s); return read.ok ? undefined : [read.refusal, read.harness, read.effort, read.other]; };
  assert.deepEqual(refusal('x/y'), ['no-prefix', '', '', '']);
  assert.deepEqual(refusal('opencode:m'), ['unknown-harness', 'opencode', '', '']);
  assert.deepEqual(refusal('pi: :high'), ['no-model', 'pi', '', '']);
  assert.deepEqual(refusal('pi:m:high:low'), ['two-efforts', 'pi', 'low', 'high']);
  assert.deepEqual(refusal('claude:m:off'), ['effort-not-accepted', 'claude', 'off', '']);
  assert.equal(readCandidate('\u0085pi:m\u0085').ok, true, 'U+0085 is a Go space');
  assert.equal(readCandidate('\ufeffpi:m').ok, false, 'U+FEFF is not');
});
