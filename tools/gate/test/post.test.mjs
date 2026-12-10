// post.test.mjs: tools/gate/post.sh against a stand-in gh: it checks the result first, then comments, sets the pf-gate
// status from the verdict and re-runs the failed gate-verify runs; nothing goes out for a commit GitHub lacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gateDir, keys, signed, tempDir } from './helpers.mjs';

const k = keys();
const head = execFileSync('git', ['-C', gateDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

function world(t, { known = true, rc } = {}) {
  const d = tempDir(t);
  mkdirSync(join(d, 'records'));
  writeFileSync(join(d, 'pub.pem'), k.publicPem);
  writeFileSync(join(d, 'records', `${head}.result`), signed(head, k.privatePem, rc ? { rcs: { G1: rc } } : {}));
  writeFileSync(join(d, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "${d}/calls"
case "$*" in
  "api repos/o/r/commits/${head} --silent") ${known ? 'exit 0' : 'echo "HTTP 422" >&2; exit 1'} ;;
  *"/comments -F body=@"*) f=\${6#body=@}; cp "$f" "${d}/body"; echo https://example.invalid/c/9 ;;
  *"/statuses/"*) exit 0 ;;
  "run list"*) echo 77 ;;
  "run rerun 77 --repo o/r --failed") exit 0 ;;
  *) echo "unexpected gh $*" >&2; exit 3 ;;
esac
`, { mode: 0o755 });
  const r = spawnSync('bash', [join(gateDir, 'post.sh'), '--repo', 'o/r', '--records', join(d, 'records'), '--public-key', join(d, 'pub.pem'), head],
    { encoding: 'utf8', env: { ...process.env, GATE_GH: join(d, 'gh') } });
  const calls = (() => { try { return readFileSync(join(d, 'calls'), 'utf8'); } catch { return ''; } })();
  return { ...r, calls, d };
}

test('a passing result: comment with the result, status success pointing at it, failed runs re-run', (t) => {
  const r = world(t);
  assert.equal(r.status, 0, r.stderr);
  const body = readFileSync(join(r.d, 'body'), 'utf8');
  assert.match(body, /```text\npolyforge-gate-result\/1\n/);
  assert.match(r.calls, new RegExp(`api -X POST repos/o/r/statuses/${head} -f state=success -f context=pf-gate .*-f target_url=https://example.invalid/c/9`));
  assert.match(r.calls, /run rerun 77 --repo o\/r --failed/);
});

test('a failing result goes out with status failure', (t) => {
  const r = world(t, { rc: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /-f state=failure -f context=pf-gate/);
});

test('a commit GitHub does not have: nothing is posted', (t) => {
  const r = world(t, { known: false });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /push it first/);
  assert.doesNotMatch(r.calls, /comments|statuses/);
});
