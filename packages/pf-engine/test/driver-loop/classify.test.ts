// The driver's own failure-text classification against Go (polyforge#286 dev.29 D2c, plan-test G1):
// conformance/tables/d2c-classify.json holds, for every string literal of the Go tests that judge failure text,
// what Go's classifyTextWith, classifyWaitFailureWith, verdictCauseWith, unresolvedModel and isHostError answer
// (dev.28's internal/polyforge/driver/d2c_vectors_test.go wrote it). Every vector is replayed here through the port. The
// named Go tests whose whole body is a classification table follow, ported by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { driver } from '../../src/seams/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import {
  FailEndedWithoutResult,
  FailExitHost,
  FailExitModel,
  FailExitOther,
  FailRateLimited,
} from '../../src/driver/state/index.ts';
import {
  classifyTextWith,
  classifyWaitFailureWith,
  isHostError,
  truncateRunes,
  unresolvedModel,
  verdictCauseWith,
} from '../../src/driver/loop/supervision.ts';

interface Wait {
  cause: string;
  exit_code: number;
  detail: string;
  source: string;
  err_text: string;
}
interface Judged {
  text_exited: [string, string];
  text_live: [string, string];
  exited: Wait;
  exited_turn_error: Wait;
  own: Wait;
  verdict: [string, string];
}
interface Vector {
  text: string;
  unresolved_model: boolean;
  host_error: boolean;
  builtin: Judged;
  added: Judged;
}
interface Table {
  rules: { transient: string[]; model: string[] };
  vectors: Vector[];
}

const tablePath = fileURLToPath(new URL('../../../../conformance/tables/d2c-classify.json', import.meta.url));
const table = JSON.parse(readFileSync(tablePath, 'utf8')) as Table;

/** A Go `(?i)…` pattern of the table as a RegExp. */
function goPattern(p: string): RegExp {
  return p.startsWith('(?i)') ? new RegExp(p.slice(4), 'iu') : new RegExp(p, 'u');
}

const rules: driver.TextRules = {
  transient: table.rules.transient.map(goPattern),
  model: table.rules.model.map(goPattern),
};

function waitOf(err: unknown, r: driver.TextRules | null): Wait {
  const [cause, exitCode, detail, source, errText] = classifyWaitFailureWith(err, r);
  return { cause, exit_code: exitCode, detail, source, err_text: errText };
}

function judge(text: string, r: driver.TextRules | null): Judged {
  return {
    text_exited: classifyTextWith(text, true, r),
    text_live: classifyTextWith(text, false, r),
    exited: waitOf(new ExitedError({ step: 's', spawnN: 3, exitCode: 1, lastError: text }), r),
    exited_turn_error: waitOf(new ExitedError({ step: 's', spawnN: 3, exitCode: 1, lastError: text, turnError: true }), r),
    own: waitOf(new Error(text), r),
    verdict: verdictCauseWith({ kind: 'step_dead', step: 's', spawnN: 3, cause: 'model_error', evidence: '', turnError: text }, r),
  };
}

test('every Go classification vector', { timeout: 60_000 }, () => {
  assert.ok(table.vectors.length > 500, `the table holds ${table.vectors.length} vectors`);
  const diffs: string[] = [];
  for (const v of table.vectors) {
    const got = {
      text: v.text,
      unresolved_model: unresolvedModel(v.text),
      host_error: isHostError(new Error(v.text)),
      builtin: judge(v.text, null),
      added: judge(v.text, rules),
    };
    try {
      assert.deepEqual(got, v);
    } catch {
      diffs.push(JSON.stringify(v.text));
    }
  }
  assert.deepEqual(diffs, [], `${diffs.length} of ${table.vectors.length} vectors differ`);
});

// Go: supervision_test.go TestClassifyWaitFailure — the table, including the driver's own errno errors.
test('TestClassifyWaitFailure', { timeout: 10_000 }, () => {
  const errno = (code: string): Error => Object.assign(new Error(`staging: ${code.toLowerCase()}`), { code });
  const cases: [string, unknown, string][] = [
    ['last signal was an error turn', new ExitedError({ exitCode: 1, turnError: true }), FailExitModel],
    ['unparseable model on stderr', new ExitedError({ exitCode: 1, lastError: 'error: model "x/y" not found (unknown model)' }), FailExitModel],
    ['401 auth', new ExitedError({ exitCode: 1, lastError: 'provider returned 401 Unauthorized' }), FailExitModel],
    ['invalid api key', new ExitedError({ exitCode: 1, lastError: 'Invalid API key provided' }), FailExitModel],
    ['quota is model-class', new ExitedError({ exitCode: 1, lastError: 'You exceeded your current quota' }), FailExitModel],
    ['403 insufficient permissions', new ExitedError({ exitCode: 1, lastError: '403 insufficient permissions' }), FailExitModel],
    ['429', new ExitedError({ exitCode: 1, lastError: 'provider returned HTTP 429' }), FailRateLimited],
    ['overloaded outranks an error turn', new ExitedError({ exitCode: 1, turnError: true, lastError: 'upstream overloaded' }), FailRateLimited],
    ['harness-reported ENOSPC', new ExitedError({ exitCode: 1, lastError: 'write: no space left on device' }), FailExitHost],
    ['harness-reported EACCES', new ExitedError({ exitCode: 1, lastError: 'open /x: permission denied' }), FailExitHost],
    ['host outranks a model-looking error turn', new ExitedError({ exitCode: 1, turnError: true, lastError: 'ENOSPC: no space left' }), FailExitHost],
    [
      'startup death: prompt write EPIPE carrying a model stderr',
      new Error('runtime: initial prompt injection failed (process torn down): write |1: broken pipe; harness stderr: Error: model "x/y" not found'),
      FailExitModel,
    ],
    [
      'startup death: 401 on stderr',
      new Error('runtime: initial prompt injection failed (process torn down): broken pipe; harness stderr: 401 Unauthorized'),
      FailExitModel,
    ],
    ['startup death with no explanation', new Error('runtime: initial prompt injection failed (process torn down): broken pipe'), FailExitOther],
    [
      'stale model text cannot taint a clean ok-turn exit',
      new ExitedError({ exitCode: 0, turnOK: true, lastError: 'rate limit 429 (earlier, retried)' }),
      FailEndedWithoutResult,
    ],
    ['a kill after an ok turn stays exit_other', new ExitedError({ exitCode: -1, signal: 'killed', turnOK: true }), FailExitOther],
    ['a crash after an ok turn stays exit_other', new ExitedError({ exitCode: 101, turnOK: true }), FailExitOther],
    ['plain crash', new ExitedError({ exitCode: 101 }), FailExitOther],
    ['operator kill', new ExitedError({ exitCode: -1, signal: 'killed' }), FailExitOther],
    ["driver's own ENOSPC", errno('ENOSPC'), FailExitHost],
    ["driver's own EACCES", errno('EPERM'), FailExitHost],
    ["driver's own other error", new Error('something odd'), FailExitOther],
  ];
  for (const [name, err, want] of cases) {
    assert.equal(classifyWaitFailureWith(err, null)[0], want, name);
  }
});

test('truncateRunes cuts on a rune boundary', { timeout: 10_000 }, () => {
  assert.equal(truncateRunes('abc', 5), 'abc');
  assert.equal(truncateRunes('😀😀😀', 2), '😀😀');
  assert.equal(truncateRunes('a😀b', 2), 'a😀');
});
