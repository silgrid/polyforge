// patterns.test.ts — `pf config set` of the [daemon] failure-classification lists (polyforge#286 dev.30 RE2SUB): the
// patterns are plain text matched case-insensitively, so a value with regular-expression characters — valid RE2 or
// not — is written as it is, and the write says one note: pf v0.3.0-dev.29 and older read the lists as RE2 regexes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hermeticEnv, runPf } from './helpers.ts';

const T = { timeout: 30_000 };

function hostFile(env: Record<string, string>): string {
  const dir = join(env['XDG_CONFIG_HOME']!, 'polyforge');
  mkdirSync(dir, { recursive: true });
  const ws = join(env['HOME']!, 'ws');
  mkdirSync(ws);
  const path = join(dir, 'cli.toml');
  writeFileSync(path, `server = "http://127.0.0.1:1"\n\n[workspace."${ws}"]\nprojects = ["a"]\n`);
  return path;
}

test('config set: a pattern list with regex characters is written as plain text and says one note', T, async () => {
  const env = hermeticEnv();
  const path = hostFile(env);
  const r = await runPf(['config', 'set', 'transient_error_patterns', '["(a*)*b", "(", "over quota"]'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, 'note: transient_error_patterns: "(a*)*b", "(" are matched as plain text (case-insensitive), not as a regular expression; ' +
    'pf v0.3.0-dev.29 and older read these lists as RE2 regexes and refuse the whole [daemon] table if one is not valid RE2 — rewrite such a pattern before going back\n');
  assert.ok(readFileSync(path, 'utf8').endsWith('\n[daemon]\ntransient_error_patterns = ["(a*)*b", "(", "over quota"]\n'));
  const get = await runPf(['--json', 'config', 'get', 'transient_error_patterns'], env);
  assert.equal(get.code, 0, get.stderr);
  assert.deepEqual(JSON.parse(get.stdout).value, ['(a*)*b', '(', 'over quota']);
});

test('config set: plain-text patterns say nothing more; a refused write says no note', T, async () => {
  const env = hermeticEnv();
  hostFile(env);
  const r = await runPf(['config', 'set', 'model_error_patterns', '["Model Retired", "gateway timeout"]'], env);
  assert.deepEqual([r.code, r.stderr], [0, '']);
  const bad = await runPf(['config', 'set', 'model_error_patterns', '["(", ""]'], env);
  assert.equal(bad.code, 1);
  assert.ok(!bad.stderr.includes('note:') && bad.stderr.includes('an empty pattern matches every failure'), bad.stderr);
});
