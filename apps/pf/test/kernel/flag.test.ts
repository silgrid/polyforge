import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FlagHelpError, FlagSet, KVList, OptString, StringList, parseCommandArgs } from '../../src/kernel/flag.ts';
import { Sink } from '../helpers.ts';

type SetName = 'pf verb' | 'pf cancel' | 'pf';
type Mode = 'parse' | 'command';

interface FlagDef {
  kind: 'bool' | 'string' | 'int' | 'optString' | 'stringList' | 'kvList';
  name: string;
  def: string;
  usage: string;
}

const SETS: Record<SetName, readonly FlagDef[]> = {
  'pf verb': [
    { kind: 'bool', name: 'json', def: 'false', usage: 'machine-readable output (server JSON as-is)' },
    { kind: 'bool', name: 'x', def: 'false', usage: 'one-letter bool' },
    { kind: 'bool', name: 'on', def: 'true', usage: 'a bool defaulting to true' },
    { kind: 'string', name: 'config', def: '', usage: 'config file (default ~/.config/polyforge/cli.toml)' },
    { kind: 'string', name: 'data-dir', def: '/var/lib/polyforge/aihub', usage: 'AIHub data directory' },
    { kind: 'string', name: 'quoted', def: 'a "b"\tc', usage: 'a default needing %q' },
    { kind: 'string', name: 's', def: '', usage: 'a `NAME` from the usage' },
    { kind: 'int', name: 'limit', def: '50', usage: 'max items' },
    { kind: 'int', name: 'n', def: '0', usage: 'a number' },
    { kind: 'int', name: 'after', def: '0', usage: 'sequence cursor' },
    { kind: 'int', name: 'every', def: '60', usage: 'cadence\nsecond line of the usage' },
    { kind: 'optString', name: 'goal', def: '', usage: 'new goal' },
    { kind: 'stringList', name: 'label', def: '', usage: 'label (repeatable)' },
    { kind: 'kvList', name: 'attr', def: '', usage: 'key=value (repeatable)' },
  ],
  'pf cancel': [],
  pf: [
    { kind: 'bool', name: 'json', def: 'false', usage: 'machine-readable output (server JSON as-is)' },
    { kind: 'string', name: 'config', def: '', usage: 'config file (default ~/.config/polyforge/cli.toml)' },
    { kind: 'bool', name: 'version', def: 'false', usage: 'print version and exit' },
  ],
};

const DEFAULTS: Record<SetName, string> = {
  pf: [
    '  -config string',
    '    \tconfig file (default ~/.config/polyforge/cli.toml)',
    '  -json',
    '    \tmachine-readable output (server JSON as-is)',
    '  -version',
    '    \tprint version and exit',
    '',
  ].join('\n'),
  'pf cancel': '',
  'pf verb': [
    '  -after int',
    '    \tsequence cursor',
    '  -attr value',
    '    \tkey=value (repeatable)',
    '  -config string',
    '    \tconfig file (default ~/.config/polyforge/cli.toml)',
    '  -data-dir string',
    '    \tAIHub data directory (default "/var/lib/polyforge/aihub")',
    '  -every int',
    '    \tcadence',
    '    \tsecond line of the usage (default 60)',
    '  -goal value',
    '    \tnew goal',
    '  -json',
    '    \tmachine-readable output (server JSON as-is)',
    '  -label value',
    '    \tlabel (repeatable)',
    '  -limit int',
    '    \tmax items (default 50)',
    '  -n int',
    '    \ta number',
    '  -on',
    '    \ta bool defaulting to true (default true)',
    '  -quoted string',
    '    \ta default needing %q (default "a \\"b\\"\\tc")',
    '  -s NAME',
    '    \ta NAME from the usage',
    '  -x\tone-letter bool',
    '',
  ].join('\n'),
};

function build(name: SetName, out: Sink): FlagSet {
  const fs = new FlagSet(name, out);
  for (const d of SETS[name]) {
    switch (d.kind) {
      case 'bool': fs.bool(d.name, d.def === 'true', d.usage); break;
      case 'string': fs.string(d.name, d.def, d.usage); break;
      case 'int': fs.int(d.name, Number(d.def), d.usage); break;
      case 'optString': fs.var(new OptString(), d.name, d.usage); break;
      case 'stringList': fs.var(new StringList(), d.name, d.usage); break;
      case 'kvList': fs.var(new KVList(), d.name, d.usage); break;
    }
  }
  return fs;
}

interface Outcome {
  err?: string;
  help?: boolean;
  rest?: string[];
  set?: Record<string, string>;
  zeroed?: string[];
}

interface DualCase extends Outcome {
  argv: string[];
  parseRest?: string[];
  command?: Outcome;
}

function runCase(setName: SetName, mode: Mode, argv: readonly string[]) {
  const out = new Sink();
  const fs = build(setName, out);
  let err: string | null = null;
  let help = false;
  let rest: string[] = [];
  try {
    if (mode === 'parse') {
      fs.parse(argv);
      rest = fs.args();
    } else {
      rest = parseCommandArgs(fs, argv);
    }
  } catch (e) {
    err = (e as Error).message;
    help = e instanceof FlagHelpError;
    rest = mode === 'parse' ? fs.args() : [];
  }
  const values: Record<string, string> = {};
  fs.visitAll((f) => (values[f.name] = f.value.string()));
  const visited: string[] = [];
  fs.visit((f) => visited.push(f.name));
  return { err, help, output: out.text(), rest, values, visited };
}

function expectedOutcome(setName: SetName, o: Outcome) {
  const values = Object.fromEntries(SETS[setName].map((d) => [d.name, d.def]));
  for (const name of o.zeroed ?? []) values[name] = '0';
  const visited: string[] = [];
  for (const [k, v] of Object.entries(o.set ?? {})) {
    values[k] = v;
    visited.push(k);
  }
  visited.sort();
  const help = o.help ?? false;
  const err = help ? 'flag: help requested' : (o.err ?? null);
  const output = err && !help ? `${err}\nUsage of ${setName}:\n${DEFAULTS[setName]}` : '';
  return { err, help, output, rest: o.rest ?? [], values, visited };
}

function assertCases(setName: SetName, cases: readonly DualCase[]): void {
  for (const c of cases) {
    const parseExpect: Outcome = {
      err: c.err,
      help: c.help,
      rest: c.parseRest ?? c.rest,
      set: c.set,
      zeroed: c.zeroed,
    };
    const commandExpect: Outcome = c.command ?? {
      err: c.err,
      help: c.help,
      rest: c.rest,
      set: c.set,
      zeroed: c.zeroed,
    };
    assert.deepEqual(
      runCase(setName, 'parse', c.argv),
      expectedOutcome(setName, parseExpect),
      `${setName} parse ${JSON.stringify(c.argv)}`,
    );
    assert.deepEqual(
      runCase(setName, 'command', c.argv),
      expectedOutcome(setName, commandExpect),
      `${setName} command ${JSON.stringify(c.argv)}`,
    );
  }
}

test('flag: printDefaults formats flag types, backtick names, tab alignment, multiline usage, and quoted defaults', { timeout: 10_000 }, () => {
  for (const name of Object.keys(SETS) as SetName[]) {
    const out = new Sink();
    build(name, out).printDefaults();
    assert.equal(out.text(), DEFAULTS[name], name);
  }
});

test('flag: boolean and string flags handle prefixes, inline values, dash values, repeats, and parse errors', { timeout: 10_000 }, () => {
  assertCases('pf verb', [
    { argv: ['-x'], set: { x: 'true' } },
    { argv: ['--x'], set: { x: 'true' } },
    { argv: ['-x=true'], set: { x: 'true' } },
    { argv: ['-x=false'], set: { x: 'false' } },
    { argv: ['-x=0'], set: { x: 'false' } },
    { argv: ['-x=T'], set: { x: 'true' } },
    { argv: ['-x', 'false'], set: { x: 'true' }, rest: ['false'] },
    { argv: ['-x=maybe'], err: 'invalid boolean value "maybe" for -x: parse error' },
    { argv: ['-x='], err: 'invalid boolean value "" for -x: parse error' },
    { argv: ['-on=false', 'rest'], set: { on: 'false' }, rest: ['rest'] },
    { argv: ['--x=false'], set: { x: 'false' } },
    { argv: ['--json', '--config', 'c.toml', 'a', 'b'], set: { json: 'true', config: 'c.toml' }, rest: ['a', 'b'] },
    { argv: ['-config=a=b'], set: { config: 'a=b' } },
    { argv: ['--config='], set: { config: '' } },
    { argv: ['-config'], err: 'flag needs an argument: -config' },
    { argv: ['-s', '-x'], set: { s: '-x' } },
    { argv: ['-config', '- 第一条'], set: { config: '- 第一条' } },
    { argv: ['--config', '-x'], set: { config: '-x' } },
    { argv: ['--config', '-'], set: { config: '-' } },
    { argv: ['-config', '--'], set: { config: '--' } },
    { argv: ['-s', 'a', '-s', 'b'], set: { s: 'b' } },
  ]);
});

test('flag: integer flags parse signed decimals and reject hex, underscores, empty, and unsafe integers', { timeout: 10_000 }, () => {
  assertCases('pf verb', [
    { argv: ['-limit', '7'], set: { limit: '7' } },
    { argv: ['--limit=0x10'], err: 'invalid value "0x10" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-limit', '010'], set: { limit: '10' } },
    { argv: ['-limit', '1_000'], err: 'invalid value "1_000" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-limit', '_1'], err: 'invalid value "_1" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-limit', '1__0'], err: 'invalid value "1__0" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-limit', '-3'], set: { limit: '-3' } },
    { argv: ['-limit', '+3'], set: { limit: '3' } },
    { argv: ['-limit', 'abc'], err: 'invalid value "abc" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-limit', '9007199254740991'], set: { limit: '9007199254740991' } },
    { argv: ['-limit', '9007199254740992'], err: 'invalid value "9007199254740992" for flag -limit: value out of range', zeroed: ['limit'] },
    { argv: ['-limit', '-9007199254740991'], set: { limit: '-9007199254740991' } },
    { argv: ['-limit', ''], err: 'invalid value "" for flag -limit: parse error', zeroed: ['limit'] },
    { argv: ['-after', '-1'], set: { after: '-1' } },
    { argv: ['-limit'], err: 'flag needs an argument: -limit' },
  ]);
});

test('flag: OptString, StringList, and KVList record values and reject malformed key=value', { timeout: 10_000 }, () => {
  assertCases('pf verb', [
    { argv: ['-goal', ''], set: { goal: '' } },
    { argv: ['-goal=x'], set: { goal: 'x' } },
    { argv: ['-label', 'a', '-label', 'b'], set: { label: 'a,b' } },
    { argv: ['-attr', 'k=v', '--attr=x=y=z'], set: { attr: 'k=v,x=y=z' } },
    { argv: ['-attr', '=v'], err: 'invalid value "=v" for flag -attr: expected key=value, got "=v"' },
    { argv: ['-attr', 'novalue'], err: 'invalid value "novalue" for flag -attr: expected key=value, got "novalue"' },
  ]);
});

test('flag: help, undefined flags, bad syntax, flagless sets, and parse vs parseCommandArgs interleaving', { timeout: 10_000 }, () => {
  assertCases('pf verb', [
    { argv: [] },
    { argv: ['a'], rest: ['a'] },
    { argv: ['-nope'], err: 'flag provided but not defined: -nope' },
    { argv: ['--nope=1'], err: 'flag provided but not defined: -nope' },
    { argv: ['-h'], help: true },
    { argv: ['--help'], help: true },
    { argv: ['-help=1'], help: true },
    { argv: ['---x'], err: 'bad flag syntax: ---x', parseRest: ['---x'] },
    { argv: ['-=x'], err: 'bad flag syntax: -=x', parseRest: ['-=x'] },
    { argv: ['--=x'], err: 'bad flag syntax: --=x', parseRest: ['--=x'] },
    { argv: ['-'], rest: ['-'] },
    { argv: ['--', '-x'], rest: ['-x'] },
    { argv: ['--', 'a', '-x'], rest: ['a', '-x'] },
    { argv: ['--', '--json'], rest: ['--json'] },
    { argv: ['a', '-x'], rest: ['a', '-x'], command: { rest: ['a'], set: { x: 'true' } } },
    {
      argv: ['a', '-x', 'b', '--limit', '3', 'c'],
      rest: ['a', '-x', 'b', '--limit', '3', 'c'],
      command: { rest: ['a', 'b', 'c'], set: { x: 'true', limit: '3' } },
    },
    { argv: ['a', '--', '-x', 'b'], rest: ['a', '--', '-x', 'b'], command: { rest: ['a', '-x', 'b'] } },
    {
      argv: ['-x', '-', '-limit', '2'],
      set: { x: 'true' },
      rest: ['-', '-limit', '2'],
      command: { set: { x: 'true', limit: '2' }, rest: ['-'] },
    },
    { argv: ['a', '-limit'], rest: ['a', '-limit'], command: { err: 'flag needs an argument: -limit' } },
    {
      argv: ['-s', 'v', 'a', '-nope'],
      set: { s: 'v' },
      rest: ['a', '-nope'],
      command: { set: { s: 'v' }, err: 'flag provided but not defined: -nope' },
    },
    {
      argv: ['a', '--config', '--x', '-x'],
      rest: ['a', '--config', '--x', '-x'],
      command: { rest: ['a'], set: { config: '--x', x: 'true' } },
    },
  ]);

  assertCases('pf cancel', [
    { argv: [] },
    { argv: ['wi_x'], rest: ['wi_x'] },
    { argv: ['--no-such-flag', 'x'], err: 'flag provided but not defined: -no-such-flag', parseRest: ['x'] },
    { argv: ['wi_x', '--no-such-flag'], rest: ['wi_x', '--no-such-flag'] },
    { argv: ['-h'], help: true },
    { argv: ['--', 'x'], rest: ['x'] },
    { argv: ['-', 'x'], rest: ['-', 'x'] },
  ]);

  assertCases('pf', [
    { argv: ['--json', 'version'], set: { json: 'true' }, rest: ['version'] },
    { argv: ['-version'], set: { version: 'true' } },
    { argv: ['--bogus'], err: 'flag provided but not defined: -bogus' },
    { argv: ['-json=nope', 'x'], err: 'invalid boolean value "nope" for -json: parse error', parseRest: ['x'] },
    { argv: ['cancel', '--json'], rest: ['cancel', '--json'], command: { rest: ['cancel'], set: { json: 'true' } } },
    { argv: ['--config', 'a', '--json', 'x'], set: { config: 'a', json: 'true' }, rest: ['x'] },
  ]);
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
