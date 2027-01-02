import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FlagHelpError, FlagSet, KVList, OptString, StringList, parseCommandArgs } from '../../src/kernel/flag.ts';
import { repoRoot, Sink } from '../helpers.ts';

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
};

function build(name: string, out: Sink): FlagSet {
  const fs = new FlagSet(name, out);
  for (const d of file.sets.find((s) => s.name === name)!.defs ?? []) {
    switch (d.kind) {
      case 'bool': fs.bool(d.name, d.def === 'true', d.usage); break;
      case 'string': fs.string(d.name, d.def, d.usage); break;
      case 'int': fs.int(d.name, Number(d.def), d.usage); break;
      case 'optString': fs.var(new OptString(), d.name, d.usage); break;
      case 'stringList': fs.var(new StringList(), d.name, d.usage); break;
      case 'kvList': fs.var(new KVList(), d.name, d.usage); break;
      default: throw new Error(d.kind);
    }
  }
  return fs;
}

test('flag: every kind of flag is printed with its type and default', { timeout: 10_000 }, () => {
  for (const s of file.sets) {
    const out = new Sink();
    build(s.name, out).printDefaults();
    assert.equal(out.text(), file.defaults[s.name], s.name);
  }
});

test('flag: every argv of the table parses as recorded (parse and parseCommandArgs)', { timeout: 10_000 }, () => {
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

test('flag: -- terminates option parsing in parseCommandArgs', { timeout: 10_000 }, () => {
  const helpOut = new Sink();
  const helpFs = build('pf verb', helpOut);
  assert.deepEqual(parseCommandArgs(helpFs, ['--', '--help']), ['--help']);
  assert.equal(helpOut.text(), '');

  const flagOut = new Sink();
  const flagFs = build('pf verb', flagOut);
  assert.deepEqual(parseCommandArgs(flagFs, ['--', '-x']), ['-x']);
  assert.equal(flagFs.on('x'), false);
  assert.equal(flagFs.changed('x'), false);

  const mixedOut = new Sink();
  const mixedFs = build('pf verb', mixedOut);
  assert.deepEqual(parseCommandArgs(mixedFs, ['a', '--', '-x', 'b']), ['a', '-x', 'b']);
  assert.equal(mixedFs.on('x'), false);
  assert.equal(mixedFs.changed('x'), false);

  const valueOut = new Sink();
  const valueFs = build('pf verb', valueOut);
  assert.deepEqual(parseCommandArgs(valueFs, ['-config', '--']), []);
  assert.equal(valueFs.text('config'), '--');
  assert.equal(valueFs.changed('config'), true);

  const doubleOut = new Sink();
  const doubleFs = build('pf verb', doubleOut);
  assert.deepEqual(parseCommandArgs(doubleFs, ['--', '--', '-x']), ['--', '-x']);
  assert.equal(doubleFs.on('x'), false);
  assert.equal(doubleFs.changed('x'), false);
});

