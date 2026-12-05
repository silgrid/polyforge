// The re2 port against Go's regexp itself: the re2 vectors of
// conformance/tables/b2-gocompat-vectors.json (written by Go, see
// conformance/go/b2gocompat) replayed through config/go/re2.ts. The other
// vectors of that file pin pf-core gostd (test/gostd-vectors.test.ts).

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import { re2CompileError, re2ToRegExp } from '../src/config/go/re2.ts';
import { goLen, goQuote } from '../src/gostd/text.ts';

type Json = any;
const V: Json = JSON.parse(readFileSync(pathJoin(repoRoot, 'conformance', 'tables', 'b2-gocompat-vectors.json'), 'utf8'));

/** Runs fn over every vector; fn returns null on a match or a description of the difference. */
function check<T>(t: TestContext, name: string, list: T[] | undefined, fn: (v: T) => string | null): void {
  assert.ok(Array.isArray(list) && list.length > 0, `${name}: no vectors in the file`);
  const failures: string[] = [];
  for (const v of list) {
    let msg: string | null;
    try {
      msg = fn(v);
    } catch (e) {
      msg = `${JSON.stringify(v)}: threw ${(e as Error).message}`;
    }
    if (msg !== null) failures.push(msg);
  }
  t.diagnostic(`${name}: ${list.length - failures.length}/${list.length} vectors pass`);
  assert.deepEqual(failures.slice(0, 25), [], `${name}: ${failures.length} of ${list.length} vectors differ from Go`);
}

const q = (s: string): string => goQuote(s);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// --- re2 begin ---
test('regexp.Compile error text', (t) => {
  check(t, 're2_compile', V.re2_compile, (v: Json) => {
    const got = re2CompileError(v.pattern);
    const want = v.error === '' ? null : v.error;
    return got === want ? null : `${q(v.pattern)}: got ${got === null ? 'ok' : q(got)}, Go ${want === null ? 'ok' : q(want)}`;
  });
  // re2ToRegExp refuses an invalid pattern with the same text
  check(t, 're2_compile (re2ToRegExp throws)', V.re2_compile.filter((v: Json) => v.error !== ''), (v: Json) => {
    try {
      re2ToRegExp(v.pattern);
    } catch (e) {
      return (e as Error).message === v.error ? null : `${q(v.pattern)}: threw ${q((e as Error).message)}, Go ${q(v.error)}`;
    }
    return `${q(v.pattern)}: no throw, Go ${q(v.error)}`;
  });
});

test('regexp.Compile limits (nesting depth, expression size)', (t) => {
  check(t, 're2_compile_limits', V.re2_compile_limits, (v: Json) => {
    const pattern = v.head + v.open.repeat(v.count) + v.mid + v.close.repeat(v.count) + v.tail;
    const got = re2CompileError(pattern);
    const want = v.error === '' ? null : v.error.replace('${pattern}', () => pattern);
    const name = `${q(v.open)}x${v.count}`;
    return got === want ? null : `${name}: got ${got === null ? 'ok' : q(got.slice(0, 80))}, Go ${want === null ? 'ok' : q(want.slice(0, 80))}`;
  });
});

test('re2.ts embeds the Unicode data of Go 1.26 (SimpleFold, \\p names)', () => {
  const src = readFileSync(pathJoin(repoRoot, 'packages', 'pf-core', 'src', 'config', 'go', 're2.ts'), 'utf8');
  const m = /^const GO_TABLES: GoTables = (.*);$/m.exec(src);
  assert.ok(m, 're2.ts has no single-line GO_TABLES constant');
  assert.deepEqual(JSON.parse(m[1]!), V.re2_tables, 'regenerate GO_TABLES in re2.ts from conformance/tables/b2-gocompat-vectors.json re2_tables');
});

test('re2ToRegExp throws for the constructs it cannot translate faithfully', () => {
  // A star or plus whose body can match empty and can also consume: Go
  // (golang.org/issue/46123) stops after an empty first iteration, JS keeps
  // iterating; there is no JS spelling of Go's order.
  for (const p of ['(|a)*', '(|a)+', '(?:a*)+', '(?:a?)*', '(a*)*', '(?:$|x)*', '(?:a|b?)+', '(?:a?){2,}', '(?:\\b|a)*', '(?:a*b*)*?']) {
    assert.throws(() => re2ToRegExp(p), /^Error: re2ToRegExp: unsupported/, p);
    assert.equal(re2CompileError(p), null, `${p} compiles in Go`);
  }
});

test('regexp FindStringIndex vs the translated RegExp', (t) => {
  const cases: Json[] = [];
  for (const p of V.re2_match ?? []) for (const c of p.inputs) cases.push({ pattern: p.pattern, ...c });
  const cache = new Map<string, RegExp>();
  check(t, 're2_match', cases, (v: Json) => {
    let rx = cache.get(v.pattern);
    if (rx === undefined) {
      rx = re2ToRegExp(v.pattern);
      cache.set(v.pattern, rx);
    }
    const m = rx.exec(v.in);
    const got = m === null ? null : [goLen(v.in.slice(0, m.index)), goLen(v.in.slice(0, m.index + m[0].length))];
    return same(got, v.index) ? null : `${q(v.pattern)} on ${q(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(v.index)} (${rx.source})`;
  });
});
// --- re2 end ---
