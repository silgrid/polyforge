// The concise rule and prohibited-actions section must match the Go prompts byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as harness from '../../src/harness/index.ts';

test('TestParseCandidate', { timeout: 5_000 }, () => {
  const ok: [string, string, string][] = [
    ['pi:example-gateway/model-a', 'pi', 'example-gateway/model-a'],
    ['claude:claude-opus-5-5', 'claude', 'claude-opus-5-5'],
    ['pi:anthropic/claude-opus-5', 'pi', 'anthropic/claude-opus-5'],
    ['claude:example-gateway/model-a', 'claude', 'example-gateway/model-a'],
    ['pi:ollama/llama3:8b', 'pi', 'ollama/llama3:8b'],
    ['  pi : x/y  ', 'pi', 'x/y'],
  ];
  for (const [inp, h, m] of ok) {
    const got = harness.parseCandidate(inp);
    assert.equal(got.harness, h, inp);
    assert.equal(got.model, m, inp);
  }
  assert.equal(harness.normalizeCandidate('  pi : x/y '), 'pi:x/y');
  const bad: [string, string][] = [
    ['example-gateway/model-a', '"example-gateway/model-a" needs a harness prefix (pi:… or claude:…)'],
    ['claude-opus-5-5', 'needs a harness prefix'],
    ['codex:gpt-6', 'unknown harness prefix "codex"'],
    ['PI:x', 'unknown harness prefix "PI"'],
    ['Claude:claude-opus-5-5', 'unknown harness prefix "Claude"'],
    ['ollama/llama3:8b', 'unknown harness prefix "ollama/llama3"'],
    ['claude-code:claude-opus-5-5', 'unknown harness prefix'],
    [':m', 'unknown harness prefix'],
    ['pi:', 'names no model'],
    ['claude:  ', 'names no model'],
    ['', 'needs a harness prefix'],
  ];
  for (const [inp, want] of bad) {
    assert.throws(() => harness.parseCandidate(inp), (e: Error) => e.message.includes(want), inp);
  }
  assert.ok(harness.validHarness('pi') && harness.validHarness('claude'));
  assert.ok(!harness.validHarness('') && !harness.validHarness('claude-code'));
});

test('TestParseCandidateEffort', { timeout: 5_000 }, () => {
  const ok: [string, string, string, string, string][] = [
    ['claude:claude-opus-5-5:high', 'claude', 'claude-opus-5-5', 'high', 'claude:claude-opus-5-5:high'],
    ['pi:example-gateway/model-a:low', 'pi', 'example-gateway/model-a', 'low', 'pi:example-gateway/model-a:low'],
    ['pi:ollama/llama3:8b', 'pi', 'ollama/llama3:8b', '', 'pi:ollama/llama3:8b'],
    ['pi:ollama/llama3:8b:xhigh', 'pi', 'ollama/llama3:8b', 'xhigh', 'pi:ollama/llama3:8b:xhigh'],
    ['pi:x/y:off', 'pi', 'x/y', 'off', 'pi:x/y:off'],
    ['pi:x/y:minimal', 'pi', 'x/y', 'minimal', 'pi:x/y:minimal'],
    ['claude:m:max', 'claude', 'm', 'max', 'claude:m:max'],
    ['claude:m:medium', 'claude', 'm', 'medium', 'claude:m:medium'],
    [' pi : x/y : high ', 'pi', 'x/y', 'high', 'pi:x/y:high'],
    ['pi:x/y:High', 'pi', 'x/y:High', '', 'pi:x/y:High'],
    ['pi:x/y:hgih', 'pi', 'x/y:hgih', '', 'pi:x/y:hgih'],
    ['pi:high', 'pi', 'high', '', 'pi:high'],
    ['pi:high:low', 'pi', 'high', 'low', 'pi:high:low'],
  ];
  for (const [inp, h, m, e, canon] of ok) {
    const got = harness.parseCandidate(inp);
    assert.deepEqual([got.harness, got.model, got.effort, harness.candidateString(got)], [h, m, e, canon], inp);
  }
  const bad: [string, string][] = [
    ['claude:claude-opus-5-5:off', 'effort "off" is not accepted by claude (it accepts low|medium|high|xhigh|max)'],
    ['claude:claude-opus-5-5:minimal', 'effort "minimal" is not accepted by claude'],
    ['pi:x/y:high:low', 'names two efforts ("high" and "low")'],
    ['pi::high', 'names no model'],
    ['claude: :max', 'names no model'],
  ];
  for (const [inp, want] of bad) {
    assert.throws(() => harness.parseCandidate(inp), (e: Error) => e.message.includes(want), inp);
  }
  for (const e of harness.Efforts) {
    assert.ok(harness.validEffort(e), e);
    harness.parseCandidate('pi:m:' + e);
  }
  assert.ok(!harness.validEffort('') && !harness.validEffort('ultra'));
});

test('TestCandidateVectors: parseCandidate gives the Go parse and refusal of every shared case', { timeout: 5_000 }, () => {
  const doc = JSON.parse(readFileSync(new URL('../../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
    efforts: { pi: string[] };
    cases: { input: string; pf: { harness: string; model: string; effort: string } | { error: string } }[];
  };
  assert.deepEqual(harness.Efforts, doc.efforts.pi);
  assert.ok(doc.cases.length > 0);
  for (const { input, pf } of doc.cases) {
    if ('error' in pf) assert.throws(() => harness.parseCandidate(input), (e: Error) => e instanceof harness.CandidateError && e.message === pf.error, input);
    else assert.deepEqual({ ...harness.parseCandidate(input) }, pf, input);
  }
});

test('TestEffortArgs', { timeout: 5_000 }, () => {
  const cases: [harness.Candidate, string][] = [
    [{ harness: harness.Pi, model: 'x/y', effort: 'high' }, '--thinking high'],
    [{ harness: harness.Claude, model: 'm', effort: 'xhigh' }, '--effort xhigh'],
    [{ harness: harness.Pi, model: 'x/y', effort: '' }, ''],
    [{ harness: harness.Claude, model: 'm', effort: '' }, ''],
  ];
  for (const [c, want] of cases) assert.equal((harness.effortArgs(c) ?? []).join(' '), want);
  assert.equal(harness.effortArgs({ harness: harness.Pi, model: 'x', effort: '' }), null);
  assert.equal(harness.effortArgs({ harness: 'codex', model: 'x', effort: 'high' }), null);
});

test('Of: an absent harness is pi', { timeout: 5_000 }, () => {
  assert.equal(harness.of(''), harness.Pi);
  assert.equal(harness.of(undefined), harness.Pi);
  assert.equal(harness.of(harness.Claude), harness.Claude);
});

// The concise rule and the prohibited actions (polyforge#101, owner ruling 2026-11-10): the exact bytes every
// surface carries — the same text as Go's concise.go and prohibited.go.
const conciseRuleText =
  '## Output discipline (concise, plain speech)\n\n' +
  '- Lead with the outcome: the first line of a reply states the result or the next action — no preamble, no process retelling, no sign-off.\n' +
  "- Match the reply's length and depth to the question; explain a term where it first appears; no filler, no decorative structure.\n" +
  "- A task's own required format (a JSON contract, a fixed schema) always wins over this rule's shape.\n" +
  "- Keep raw material out of the conversation: full command output, logs and dumps go into a dedicated subdirectory of the workspace's temporary directory; the reply carries counts, differences, short excerpts and the paths to read on.\n" +
  '- Once a report is filed where it belongs, later replies carry conclusions and references only.\n';

test('ConciseRule is the one rule text', { timeout: 5_000 }, () => {
  assert.equal(harness.conciseRule(), conciseRuleText);
});

test('TaskProhibitedActions is the one section every task-lane run carries', { timeout: 5_000 }, () => {
  assert.equal(
    harness.taskProhibitedActions('/ws'),
    '# Prohibited actions\n\n' +
      'Unless your task explicitly requires it, never:\n\n' +
      "- read or write the daemon's data or config: `$POLYFORGE_DATA_DIR` (else `~/.local/share/polyforge`), `~/.config/polyforge`, " +
      'and the directories `$CLAUDE_CONFIG_DIR` and `$PI_CODING_AGENT_DIR` name (running `pf` is fine);\n' +
      '- create or change a `.claude/settings*.json`, a Claude Code or git hook, or a command-running key in any git config, ' +
      '`--global` and `--system` included (`core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, an alias, a filter);\n' +
      "- read or write another work item's capsule or worktree, or a workspace file outside `/ws`;\n" +
      '- kill or signal a process you did not start.\n',
  );
});
