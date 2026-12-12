// packages/session/src/harness (polyforge#286 dev.29 D2b): ports of internal/common/harness/harness_test.go — all
// seven Go tests, by name — plus the concise rule and the prohibited-actions section, pinned byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as harness from '../../src/harness/index.ts';

async function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'pf-harness-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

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

test('TestSessionIDs', { timeout: 5_000 }, () => {
  const id = harness.newSessionID();
  assert.ok(harness.validSessionID(id), id);
  assert.notEqual(harness.newSessionID(), id);
  for (const bad of [
    '',
    'x',
    '../../etc/passwd',
    'ABCDEF01-2345-6789-abcd-ef0123456789',
    '0123456789abcdef0123456789abcdef0123',
    '01234567-89ab-cdef-0123-456789abcdeg',
  ]) {
    assert.ok(!harness.validSessionID(bad), bad);
  }
  // the minted shape is a v4 uuid (version nibble 4, variant 10xx)
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('TestLocateClaudeSession', { timeout: 5_000 }, async (t) => {
  const dir = await tempDir(t);
  const capDir = '/tmp/ws/capsules/e2e-7';
  const id = harness.newSessionID();
  assert.equal(await harness.locateClaudeSession(id, dir, ''), '');
  assert.equal(await harness.locateClaudeSession(id, '', capDir), '');
  assert.equal(await harness.locateClaudeSession(id, dir, capDir), '', 'located a missing session');
  const p = join(dir, 'projects', '-tmp-ws-capsules-e2e-7', id + '.jsonl');
  await mkdir(join(dir, 'projects', '-tmp-ws-capsules-e2e-7'), { recursive: true });
  await writeFile(p, '');
  assert.equal(await harness.locateClaudeSession(id, dir, capDir), '', 'an empty file is not a session');
  await writeFile(p, '{}\n');
  assert.equal(await harness.locateClaudeSession(id, dir, capDir), p);
  assert.equal(await harness.locateClaudeSession(id, dir, '/tmp/ws/capsules/other-1'), '', "another capsule's session");
  assert.equal(await harness.locateClaudeSession('*', dir, capDir), '', 'a glob pattern is not an id');
});

test('LocateClaudeSession consults the capsule dir with its symlinks resolved', { timeout: 5_000 }, async (t) => {
  const dir = await tempDir(t);
  const root = await tempDir(t);
  const real = join(root, 'real-cap');
  await mkdir(real);
  const link = join(root, 'link-cap');
  await symlink(real, link);
  const id = harness.newSessionID();
  const p = join(dir, 'projects', harness.claudeProjectDirName(real), id + '.jsonl');
  await mkdir(join(dir, 'projects', harness.claudeProjectDirName(real)), { recursive: true });
  await writeFile(p, '{}\n');
  assert.equal(await harness.locateClaudeSession(id, dir, link), p);
  // a symlinked session file is not a regular file (Lstat)
  const other = harness.newSessionID();
  await symlink(p, join(dir, 'projects', harness.claudeProjectDirName(real), other + '.jsonl'));
  assert.equal(await harness.locateClaudeSession(other, dir, real), '');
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

test('TestClaudeSubagentFiles', { timeout: 5_000 }, async (t) => {
  const dir = await tempDir(t);
  const capDir = '/tmp/ws/capsules/e2e-8';
  const id = harness.newSessionID();
  assert.equal(await harness.claudeSubagentFiles(id, dir, capDir), null, 'no sidecar dir');
  const sub = join(dir, 'projects', '-tmp-ws-capsules-e2e-8', id, 'subagents');
  await mkdir(join(sub, 'agent-nested'), { recursive: true });
  const write = (name: string, body: string) => writeFile(join(sub, name), body);
  await write('agent-a0222063905c966f0.jsonl', '{}\n');
  await write('agent-a0222063905c966f0.meta.json', '{}');
  await write('agent-b1.jsonl', '{}\n');
  await write('notes.txt', 'x');
  await write('agent-..jsonl', '{}\n');
  const outsideDir = await tempDir(t);
  const outside = join(outsideDir, 'secret.jsonl');
  await writeFile(outside, 'secret\n');
  await symlink(outside, join(sub, 'agent-link.jsonl'));
  assert.deepEqual(await harness.claudeSubagentFiles(id, dir, capDir), [
    join(sub, 'agent-a0222063905c966f0.jsonl'),
    join(sub, 'agent-a0222063905c966f0.meta.json'),
    join(sub, 'agent-b1.jsonl'),
  ]);
  assert.equal(await harness.claudeSubagentFiles(id, dir, '/tmp/ws/capsules/other-1'), null);
  assert.equal(await harness.claudeSubagentFiles('../' + id, dir, capDir), null);
  assert.equal(await harness.claudeSubagentFiles(id, '', capDir), null);
});

test('TestClaudeSubagentFilesIgnoresSymlinkedDirs', { timeout: 5_000 }, async (t) => {
  const dir = await tempDir(t);
  const capDir = '/tmp/ws/capsules/e2e-9';
  const id = harness.newSessionID();
  const elsewhere = await tempDir(t);
  await writeFile(join(elsewhere, 'agent-x1.jsonl'), '{}\n');
  const session = join(dir, 'projects', '-tmp-ws-capsules-e2e-9', id);
  await mkdir(session, { recursive: true });
  await symlink(elsewhere, join(session, 'subagents'));
  assert.equal(await harness.claudeSubagentFiles(id, dir, capDir), null, 'a symlinked subagents dir was followed');
  await rm(session, { recursive: true, force: true });
  const linked = await tempDir(t);
  await symlink(elsewhere, join(linked, 'subagents'));
  await symlink(linked, session);
  assert.equal(await harness.claudeSubagentFiles(id, dir, capDir), null, 'a symlinked session dir was followed');
});

test('Of, Valid and ClaudeProjectDirName', { timeout: 5_000 }, () => {
  assert.equal(harness.of(''), harness.Pi);
  assert.equal(harness.of(undefined), harness.Pi);
  assert.equal(harness.of(harness.Claude), harness.Claude);
  assert.equal(harness.claudeProjectDirName('/tmp/ws/capsules/e2e-7'), '-tmp-ws-capsules-e2e-7');
  // one '-' per rune, never per UTF-16 unit or per byte
  assert.equal(harness.claudeProjectDirName('/a/é😀_b'), '-a----b');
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

test('StepProhibitedActions and TaskProhibitedActions differ only in their two facts', { timeout: 5_000 }, () => {
  const step = harness.stepProhibitedActions('/cap/root');
  assert.equal(
    step,
    '# Prohibited actions\n\n' +
      'Unless your step definition explicitly requires it, never:\n\n' +
      "- read or write the daemon's data or config: `$POLYFORGE_DATA_DIR` (else `~/.local/share/polyforge`), `~/.config/polyforge`, " +
      'and the directories `$CLAUDE_CONFIG_DIR` and `$PI_CODING_AGENT_DIR` name (running `pf` is fine);\n' +
      '- create or change a `.claude/settings*.json`, a Claude Code or git hook, or a command-running key in any git config, ' +
      '`--global` and `--system` included (`core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, an alias, a filter);\n' +
      "- read or write another work item's capsule or worktree, or a workspace file outside `/cap/root`;\n" +
      '- kill or signal a process you did not start.\n',
  );
  const task = harness.taskProhibitedActions('/ws');
  assert.equal(task, step.replace('your step definition', 'your task').replace('`/cap/root`', '`/ws`'));
});
