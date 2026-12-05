// flag.test.ts — the TS FlagSet against Go's flag package
// (conformance/tables/c0-flag-vectors.json, written by
// conformance/go/c0xval): every vector's argv through Parse and through
// cli.go's parseCommandArgs gives the same error text, output, rest,
// values and visited set; PrintDefaults is byte-identical; strconv.Quote
// and time.Duration's parse/print agree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FlagHelpError, FlagSet, KVList, OptString, StringList, parseCommandArgs, goQuote, parseGoDuration, formatGoDuration } from '../../src/kernel/flag.ts';
import { repoRoot, Sink } from './helpers.ts';

interface Def {
  kind: string;
  name: string;
  def: string;
  usage: string;
}
interface Case {
  set: string;
  mode: 'parse' | 'command';
  argv: string[];
  err: string | null;
  help: boolean;
  output: string;
  rest: string[];
  values: Record<string, string>;
  visited: string[];
}
const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'c0-flag-vectors.json'), 'utf8')) as {
  sets: { name: string; defs: Def[] | null }[];
  defaults: Record<string, string>;
  cases: Case[];
  quote: [string, string][];
  durations: [string, string][];
};

function build(name: string, out: Sink): FlagSet {
  const fs = new FlagSet(name, out);
  for (const d of file.sets.find((s) => s.name === name)!.defs ?? []) {
    switch (d.kind) {
      case 'bool': fs.bool(d.name, d.def === 'true', d.usage); break;
      case 'string': fs.string(d.name, d.def, d.usage); break;
      case 'int': fs.int(d.name, Number(d.def), d.usage); break;
      case 'int64': fs.int64(d.name, Number(d.def), d.usage); break;
      case 'duration': fs.duration(d.name, Number(parseGoDuration(d.def)) / 1e6, d.usage); break;
      case 'optString': fs.var(new OptString(), d.name, d.usage); break;
      case 'stringList': fs.var(new StringList(), d.name, d.usage); break;
      case 'kvList': fs.var(new KVList(), d.name, d.usage); break;
      default: throw new Error(d.kind);
    }
  }
  return fs;
}

test('flag: PrintDefaults is Go’s, byte for byte', { timeout: 10_000 }, () => {
  for (const s of file.sets) {
    const out = new Sink();
    build(s.name, out).printDefaults();
    assert.equal(out.text(), file.defaults[s.name], s.name);
  }
});

test('flag: every vector parses as Go’s flag (Parse and parseCommandArgs)', { timeout: 10_000 }, () => {
  assert.ok(file.cases.length >= 140, `only ${file.cases.length} cases`);
  const bad: string[] = [];
  for (const c of file.cases) {
    const out = new Sink();
    const fs = build(c.set, out);
    let err: string | null = null;
    let help = false;
    let rest: string[] = [];
    try {
      if (c.mode === 'parse') {
        fs.parse(c.argv);
        rest = fs.args();
      } else {
        rest = parseCommandArgs(fs, c.argv);
      }
    } catch (e) {
      err = (e as Error).message;
      help = e instanceof FlagHelpError;
      rest = c.mode === 'parse' ? fs.args() : [];
    }
    const values: Record<string, string> = {};
    fs.visitAll((f) => (values[f.name] = f.value.string()));
    const visited: string[] = [];
    fs.visit((f) => visited.push(f.name));
    const got = { err, help, output: out.text(), rest, values, visited };
    const want = { err: c.err, help: c.help, output: c.output, rest: c.rest, values: c.values, visited: c.visited };
    try {
      assert.deepEqual(got, want);
    } catch (e) {
      bad.push(`${c.set} ${c.mode} ${JSON.stringify(c.argv)}: ${(e as Error).message}`);
    }
  }
  assert.equal(bad.length, 0, bad.join('\n\n'));
});

test('flag: strconv.Quote and time.Duration agree with Go', { timeout: 10_000 }, () => {
  for (const [s, want] of file.quote) assert.equal(goQuote(s), want, JSON.stringify(s));
  for (const [s, want] of file.durations) {
    const ns = parseGoDuration(s);
    assert.equal(ns === null ? 'error' : formatGoDuration(ns), want, JSON.stringify(s));
  }
});
