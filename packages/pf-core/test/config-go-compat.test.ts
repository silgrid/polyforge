// The config/go primitives against the Go standard library itself: every
// vector of conformance/tables/b2-gocompat-vectors.json (written by Go, see
// conformance/go/b2gocompat) replayed through the TS port. Strings in the
// file carry invalid UTF-8 bytes as lone surrogates U+DC80–U+DCFF, the form
// text.ts's decodeGoString gives them.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import { atoi, parseBool, parseFloat64 } from '../src/config/go/strconv.ts';
import { parseDuration } from '../src/config/go/duration.ts';
import { formatDuration } from './go-duration-format.ts';
import { re2CompileError, re2ToRegExp } from '../src/config/go/re2.ts';
import { parseURL } from '../src/config/go/url.ts';
import * as fp from '../src/config/go/filepath.ts';
import {
  decodeGoString, encodeGoString, goLen, goQuote, goToLower, isGoPrint, isGoSpace, trimSpace,
} from '../src/config/go/text.ts';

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

// ---------------------------------------------------------------- strconv

test('strconv.Atoi', (t) => {
  check(t, 'atoi', V.atoi, (v: Json) => {
    const got = atoi(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${got}, Go errors`;
    if (got === null) return `${q(v.in)}: got error, Go ${v.out}`;
    return Object.is(got, Number(v.out)) ? null : `${q(v.in)}: got ${got}, Go ${v.out}`;
  });
});

function float64Bits(f: number): string {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, f);
  return dv.getBigUint64(0).toString(16).padStart(16, '0');
}

test('strconv.ParseFloat(s, 64)', (t) => {
  check(t, 'parse_float', V.parse_float, (v: Json) => {
    const got = parseFloat64(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${got}, Go errors`;
    if (got === null) return `${q(v.in)}: got error, Go bits ${v.bits}`;
    if (v.nan) return Number.isNaN(got) ? null : `${q(v.in)}: got ${got}, Go NaN`;
    return float64Bits(got) === v.bits ? null : `${q(v.in)}: got bits ${float64Bits(got)}, Go ${v.bits}`;
  });
});

test('strconv.ParseBool', (t) => {
  check(t, 'parse_bool', V.parse_bool, (v: Json) => {
    const got = parseBool(v.in);
    const want = v.ok ? v.out : null;
    return got === want ? null : `${q(v.in)}: got ${got}, Go ${want}`;
  });
});

// ---------------------------------------------------------------- time

test('time.ParseDuration', (t) => {
  check(t, 'parse_duration', V.parse_duration, (v: Json) => {
    const got = parseDuration(v.in);
    const want = v.ok ? BigInt(v.ns) : null;
    return got === want ? null : `${q(v.in)}: got ${got}, Go ${want}`;
  });
});

test('time.Duration.String', (t) => {
  check(t, 'format_duration', V.format_duration, (v: Json) => {
    const got = formatDuration(BigInt(v.ns));
    return got === v.out ? null : `${v.ns}: got ${q(got)}, Go ${q(v.out)}`;
  });
});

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

// ---------------------------------------------------------------- net/url

test('net/url.Parse + Hostname/Port/Path', (t) => {
  check(t, 'url', V.url, (v: Json) => {
    const got = parseURL(v.in);
    if (!v.ok) return got === null ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go errors`;
    const want = { scheme: v.scheme, host: v.host, hostname: v.hostname, port: v.port, path: v.path };
    return same(got, want) ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(want)}`;
  });
});

// ---------------------------------------------------------------- path/filepath

test('path/filepath (Unix)', async (t) => {
  const unary = (name: string, fn: (s: string) => unknown) =>
    t.test(name, (tt) => check(tt, `filepath_${name}`, V[`filepath_${name}`], (v: Json) => {
      const got = fn(v.in);
      return same(got, v.out) ? null : `${q(v.in)}: got ${JSON.stringify(got)}, Go ${JSON.stringify(v.out)}`;
    }));
  await unary('clean', fp.clean);
  await unary('is_abs', fp.isAbs);
  await unary('split_list', fp.splitList);
  await unary('ext', fp.ext);
  await unary('base', fp.base);
  await unary('dir', fp.dir);
  await t.test('join', (tt) => check(tt, 'filepath_join', V.filepath_join, (v: Json) => {
    const got = fp.join(...v.elems);
    return got === v.out ? null : `${JSON.stringify(v.elems)}: got ${q(got)}, Go ${q(v.out)}`;
  }));
  await t.test('rel', (tt) => check(tt, 'filepath_rel', V.filepath_rel, (v: Json) => {
    const got = fp.rel(v.base, v.targ);
    const want = v.ok ? v.out : null;
    return got === want ? null : `${q(v.base)}, ${q(v.targ)}: got ${got}, Go ${want}`;
  }));
  await t.test('abs', (tt) => check(tt, 'filepath_abs', V.filepath_abs, (v: Json) => {
    const got = fp.abs(v.in, v.cwd);
    return got === v.out ? null : `${q(v.in)} in ${q(v.cwd)}: got ${q(got)}, Go ${q(v.out)}`;
  }));
  await t.test('abs defaults to process.cwd()', () => {
    assert.equal(fp.abs('x/../y'), fp.join(process.cwd(), 'y'));
    assert.equal(fp.abs('/a/./b/'), '/a/b');
  });
});

// ---------------------------------------------------------------- text.ts

test('text.ts: strconv.Quote', (t) => {
  check(t, 'text_quote', V.text_quote, (v: Json) => (goQuote(v.in) === v.out ? null : `${JSON.stringify(v.in)}: got ${goQuote(v.in)}, Go ${v.out}`));
});

test('text.ts: strings.TrimSpace', (t) => {
  check(t, 'text_trim_space', V.text_trim_space, (v: Json) => {
    const got = trimSpace(v.in);
    return got === v.out ? null : `${q(v.in)}: got ${q(got)}, Go ${q(v.out)}`;
  });
});

test('text.ts: strings.ToLower', (t) => {
  check(t, 'text_to_lower', V.text_to_lower, (v: Json) => {
    const got = goToLower(v.in);
    return got === v.out ? null : `${q(v.in)}: got ${q(got)}, Go ${q(v.out)}`;
  });
});

test('text.ts: UTF-8 bytes <-> string (surrogate escape)', (t) => {
  check(t, 'text_bytes', V.text_bytes, (v: Json) => {
    const bytes = Buffer.from(v.hex, 'hex');
    const dec = decodeGoString(bytes);
    if (dec !== v.str) return `${v.hex}: decoded ${JSON.stringify(dec)}, Go ${JSON.stringify(v.str)}`;
    const enc = encodeGoString(v.str).toString('hex');
    if (enc !== v.hex) return `${JSON.stringify(v.str)}: encoded ${enc}, Go ${v.hex}`;
    return goLen(v.str) === bytes.length ? null : `${v.hex}: goLen ${goLen(v.str)}, Go ${bytes.length}`;
  });
});

/** Expands [lo, hi] ranges to a membership test over 0..0x10FFFF. */
function rangeSet(ranges: [number, number][]): Uint8Array {
  const set = new Uint8Array(0x110000);
  for (const [lo, hi] of ranges) set.fill(1, lo, hi + 1);
  return set;
}

/** Collapses sorted code points to [lo, hi] ranges. */
function toRanges(cps: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const cp of cps) {
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === cp - 1) last[1] = cp;
    else out.push([cp, cp]);
  }
  return out;
}

const isSurrogate = (cp: number): boolean => cp >= 0xd800 && cp <= 0xdfff;

test('text.ts: unicode.IsSpace over every code point', () => {
  const goSet = rangeSet(V.text_space);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) if (isGoSpace(cp) !== (goSet[cp] === 1)) diff.push(cp);
  assert.deepEqual(toRanges(diff), []);
});

// text.ts answers from Go's own tables (unicode-go.ts, generated by
// conformance/go/b2gocompat), so both comparisons are exact over every code
// point whatever Unicode version the JS engine carries.
test('text.ts: strconv.IsPrint over every code point', () => {
  const goSet = rangeSet(V.text_print);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) if (isGoPrint(cp) !== (goSet[cp] === 1)) diff.push(cp);
  assert.deepEqual(toRanges(diff), []);
});

test('text.ts: unicode.ToLower over every code point', () => {
  const goLower = new Map<number, number>(V.text_lower_map);
  const diff: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (isSurrogate(cp)) continue; // a lone surrogate in a TS string is an invalid byte, not a rune
    const want = goLower.get(cp) ?? cp;
    if (goToLower(String.fromCodePoint(cp)) !== String.fromCodePoint(want)) diff.push(cp);
  }
  assert.deepEqual(toRanges(diff), []);
});
