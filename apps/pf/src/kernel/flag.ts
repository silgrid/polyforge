// pf's flags over Node's parseArgs: `-name` and `--name` alike, one line for an error, then the usage.

import { parseArgs } from 'node:util';
import { diagnosticString } from '@polyforge/kernel';

export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

export class FlagHelpError extends Error {
  constructor() {
    super('flag: help requested');
    this.name = 'FlagHelpError';
  }
}

/** set throws an Error whose message is the reason printed. */
export interface Value {
  string(): string;
  set(s: string): void;
}

export type FlagKind = 'bool' | 'string' | 'int' | 'value';

export interface Flag {
  name: string;
  usage: string;
  value: Value;
  /** the default as text */
  defValue: string;
  kind: FlagKind;
}

export interface Ref<T> {
  readonly value: T;
}

const errParse = 'parse error';
const errRange = 'value out of range';

class BoolValue implements Value, Ref<boolean> {
  value: boolean;
  constructor(v: boolean) {
    this.value = v;
  }
  string(): string {
    return this.value ? 'true' : 'false';
  }
  set(s: string): void {
    this.value = /^(?:1|t|T|TRUE|True|true)$/.test(s);
    if (!this.value && !/^(?:0|f|F|FALSE|False|false)$/.test(s)) throw new Error(errParse);
  }
}

class StringValue implements Value, Ref<string> {
  value: string;
  constructor(v: string) {
    this.value = v;
  }
  string(): string {
    return this.value;
  }
  set(s: string): void {
    this.value = s;
  }
}

/** Decimal, with an optional sign. */
class IntValue implements Value, Ref<number> {
  value: number;
  constructor(v: number) {
    this.value = v;
  }
  string(): string {
    return String(this.value);
  }
  set(s: string): void {
    const n = /^[+-]?\d+$/.test(s) ? Number(s) : undefined;
    this.value = Number.isSafeInteger(n) ? n! : 0;
    if (n === undefined) throw new Error(errParse);
    if (n !== this.value) throw new Error(errRange);
  }
}

const ZERO: Record<FlagKind, string> = { bool: 'false', string: '', int: '0', value: '' };

/** The message is already written to the set's output, with the usage. */
export class FlagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlagError';
  }
}

export class FlagSet {
  readonly name: string;
  output: Writer;
  /** null = the default, "Usage of <name>:" + printDefaults */
  usage: (() => void) | null = null;
  readonly #formal = new Map<string, Flag>();
  readonly #actual = new Map<string, Flag>();
  #args: string[] = [];

  constructor(name: string, output: Writer) {
    this.name = name;
    this.output = output;
  }

  #define(value: Value, name: string, usage: string, kind: FlagKind): void {
    if (this.#formal.has(name)) throw new Error(`${this.name} flag redefined: ${name}`);
    if (name.startsWith('-')) throw new Error(`flag ${JSON.stringify(name)} begins with -`);
    if (name.includes('=')) throw new Error(`flag ${JSON.stringify(name)} contains =`);
    this.#formal.set(name, { name, usage, value, defValue: value.string(), kind });
  }

  bool(name: string, value: boolean, usage: string): Ref<boolean> {
    const v = new BoolValue(value);
    this.#define(v, name, usage, 'bool');
    return v;
  }
  string(name: string, value: string, usage: string): Ref<string> {
    const v = new StringValue(value);
    this.#define(v, name, usage, 'string');
    return v;
  }
  int(name: string, value: number, usage: string): Ref<number> {
    const v = new IntValue(value);
    this.#define(v, name, usage, 'int');
    return v;
  }
  var(value: Value, name: string, usage: string): void {
    this.#define(value, name, usage, 'value');
  }

  /** The value of a flag, by its name. */
  text(name: string): string {
    return this.#formal.get(name)!.value.string();
  }
  on(name: string): boolean {
    return this.text(name) === 'true';
  }
  number(name: string): number {
    return Number(this.text(name));
  }

  #fail(msg: string, rest: string[]): FlagError {
    this.#args = rest;
    this.output.write(msg + '\n');
    this.printUsage();
    return new FlagError(msg);
  }

  /** `t`, one flag of `args`: t.index is its word, the next word its value unless that is inline. */
  #read(t: { name: string; index: number; value?: string; inlineValue?: boolean }, args: readonly string[]): void {
    const { name } = t;
    if (name === '' || name.startsWith('-') || name.startsWith('=')) throw this.#fail(`bad flag syntax: ${args[t.index]}`, args.slice(t.index));
    const next = t.value !== undefined && !t.inlineValue;
    const value = next ? args[t.index + 1]! : t.value;
    const rest = args.slice(t.index + (next ? 2 : 1));
    const flag = this.#formal.get(name);
    if (!flag) {
      if (name === 'help' || name === 'h') {
        this.printUsage();
        throw new FlagHelpError();
      }
      throw this.#fail(`flag provided but not defined: -${name}`, rest);
    }
    const bool = flag.kind === 'bool';
    if (value === undefined && !bool) throw this.#fail(`flag needs an argument: -${name}`, rest);
    try {
      flag.value.set(value ?? 'true');
    } catch (e) {
      throw this.#fail(`invalid ${bool ? 'boolean value' : 'value'} ${diagnosticString(value!)} for ${bool ? '' : 'flag '}-${name}: ${(e as Error).message}`, rest);
    }
    this.#actual.set(name, flag);
  }

  /**
   * Reads the flags before the first positional, args() then holding it and the rest; with `anywhere` the flags between
   * the positionals too. A "--" is dropped. Throws after writing the error and the usage.
   */
  parse(args: readonly string[], anywhere = false): void {
    const options = Object.fromEntries([...this.#formal.values()].map((f) => [f.name, { type: f.kind === 'bool' ? 'boolean' as const : 'string' as const }]));
    // parseArgs reads `-name` as single letters. A value may get the second dash too: values are taken from args.
    const words = args.map((a) => a.replace(/^-(?=[^-])/, '--'));
    this.#args = [];
    // not strict: a value may start with "-"
    for (const t of parseArgs({ args: words, options, strict: false, allowPositionals: true, tokens: true }).tokens) {
      if (t.kind === 'option') {
        this.#read(t, args);
      } else if (!anywhere) {
        this.#args = args.slice(t.kind === 'positional' ? t.index : t.index + 1);
        return;
      } else if (t.kind === 'positional') {
        this.#args.push(args[t.index]!);
      } else {
        const before = this.#args;
        this.parse(args.slice(t.index + 1), true);
        this.#args = [...before, ...this.#args];
        return;
      }
    }
  }
  args(): string[] {
    return [...this.#args];
  }
  lookup(name: string): Flag | undefined {
    return this.#formal.get(name);
  }
  visitAll(fn: (f: Flag) => void): void {
    for (const k of [...this.#formal.keys()].sort(cmp)) fn(this.#formal.get(k)!);
  }
  visit(fn: (f: Flag) => void): void {
    for (const k of [...this.#actual.keys()].sort(cmp)) fn(this.#actual.get(k)!);
  }
  changed(name: string): boolean {
    return this.#actual.has(name);
  }
  hasFlags(): boolean {
    return this.#formal.size > 0;
  }
  printDefaults(): void {
    this.visitAll((flag) => {
      let b = `  -${flag.name}`;
      const { name, usage } = unquoteUsage(flag);
      if (name.length > 0) b += ' ' + name;
      if (Buffer.byteLength(b) <= 4) b += '\t';
      else b += '\n    \t';
      b += usage.replaceAll('\n', '\n    \t');
      if (flag.defValue !== ZERO[flag.kind]) {
        b += flag.kind === 'string' ? ` (default ${diagnosticString(flag.defValue)})` : ` (default ${flag.defValue})`;
      }
      this.output.write(b + '\n');
    });
  }
  printUsage(): void {
    if (this.usage) {
      this.usage();
      return;
    }
    this.output.write(this.name === '' ? 'Usage:\n' : `Usage of ${this.name}:\n`);
    this.printDefaults();
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The back-quoted name (or the type name) and the usage without the quotes. */
export function unquoteUsage(f: Flag): { name: string; usage: string } {
  const usage = f.usage;
  const i = usage.indexOf('`');
  if (i >= 0) {
    const j = usage.indexOf('`', i + 1);
    if (j >= 0) {
      const name = usage.slice(i + 1, j);
      return { name, usage: usage.slice(0, i) + name + usage.slice(j + 1) };
    }
  }
  return { name: f.kind === 'bool' ? '' : f.kind, usage };
}

export function subFlags(cli: { readonly stderr: Writer }, name: string): FlagSet {
  return new FlagSet('pf ' + name, cli.stderr);
}

/**
 * Flags may stand anywhere among the positionals; a set without flags stops at the first positional and hands the rest
 * over verbatim. Throws once the set printed the error and usage: the caller exits 2.
 */
export function parseCommandArgs(fs: FlagSet, args: readonly string[]): string[] {
  fs.parse(args, fs.hasFlags());
  return fs.args();
}

/** Records whether it was given (PATCH semantics). */
export class OptString implements Value {
  val = '';
  isSet = false;
  string(): string {
    return this.val;
  }
  set(s: string): void {
    this.val = s;
    this.isSet = true;
  }
  ptr(): string | undefined {
    return this.isSet ? this.val : undefined;
  }
}

export class StringList implements Value {
  readonly items: string[] = [];
  string(): string {
    return this.items.join(',');
  }
  set(s: string): void {
    this.items.push(s);
  }
}

export class KVList implements Value {
  readonly items: { key: string; value: string }[] = [];
  string(): string {
    return this.items.map((kv) => kv.key + '=' + kv.value).join(',');
  }
  set(s: string): void {
    const eq = s.indexOf('=');
    if (eq <= 0) throw new Error(`expected key=value, got ${diagnosticString(s)}`);
    this.items.push({ key: s.slice(0, eq), value: s.slice(eq + 1) });
  }
}
