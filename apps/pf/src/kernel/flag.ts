// Go's flag package (ContinueOnError) as pf uses it: the same parsing, error lines and PrintDefaults layout.

import { diagnosticString } from '@polyforge/kernel';
import { durationNs, durationText } from './duration.ts';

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
  /** true = the flag takes no separate argument */
  isBoolFlag?(): boolean;
}

export type FlagKind = 'bool' | 'string' | 'int' | 'int64' | 'duration' | 'value';

export interface Flag {
  name: string;
  usage: string;
  value: Value;
  /** the default as text */
  defValue: string;
  kind: FlagKind;
  /** for kind 'value': the text of the type's zero value, whose default is not printed; default "" */
  zeroString?: string;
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
  isBoolFlag(): boolean {
    return true;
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

/** 64-bit, held exactly as a bigint. */
abstract class IntValue implements Value {
  protected v: bigint;
  constructor(v: number | bigint) {
    this.v = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
  }
  /** the exact value: what a flag forwarded to the wire as typed reads */
  get big(): bigint {
    return this.v;
  }
  string(): string {
    return this.v.toString();
  }
  set(s: string): void {
    const unsigned = s.replace(/^[+-]/, '');
    // A leading zero is octal. A separator is also allowed immediately after a radix prefix.
    if (!/^(?:0x_?[\da-f](?:_?[\da-f])*|0b_?[01](?:_?[01])*|0o?_?[0-7](?:_?[0-7])*|0|[1-9](?:_?\d)*)$/i.test(unsigned)) {
      this.v = 0n;
      throw new Error(errParse);
    }
    const digits = unsigned.replaceAll('_', '').replace(/^0(?=\d)/, '0o');
    this.v = BigInt(digits) * (s.startsWith('-') ? -1n : 1n);
    if (BigInt.asIntN(64, this.v) !== this.v) {
      this.v = this.v < 0n ? -(1n << 63n) : (1n << 63n) - 1n;
      throw new Error(errRange);
    }
  }
}

/** value is exact within ±2^53 (the bounded counts and sizes); big always is. */
export interface IntRef extends Ref<number> {
  readonly big: bigint;
}

class IntNumberValue extends IntValue implements IntRef {
  get value(): number {
    return Number(this.v);
  }
}

class Int64Value extends IntValue implements Ref<bigint> {
  get value(): bigint {
    return this.v;
  }
}

class DurationValue implements Value, Ref<number> {
  #ns: bigint;
  constructor(ms: number) {
    this.#ns = BigInt(Math.round(ms * 1e6));
  }
  get value(): number {
    return Number(this.#ns) / 1e6;
  }
  string(): string {
    return durationText(this.#ns);
  }
  set(s: string): void {
    const ns = durationNs(s);
    this.#ns = ns ?? 0n;
    if (ns === null) throw new Error(errParse);
  }
}

const ZERO: Record<Exclude<FlagKind, 'value'>, string> = { bool: 'false', string: '', int: '0', int64: '0', duration: '0s' };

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

  #define(value: Value, name: string, usage: string, kind: FlagKind, zeroString?: string): void {
    if (this.#formal.has(name)) throw new Error(`${this.name} flag redefined: ${name}`);
    if (name.startsWith('-')) throw new Error(`flag ${JSON.stringify(name)} begins with -`);
    if (name.includes('=')) throw new Error(`flag ${JSON.stringify(name)} contains =`);
    this.#formal.set(name, { name, usage, value, defValue: value.string(), kind, zeroString });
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
  int(name: string, value: number, usage: string): IntRef {
    const v = new IntNumberValue(value);
    this.#define(v, name, usage, 'int');
    return v;
  }
  /** An exact bigint: a cursor or seq is forwarded as typed, never through a JS number. */
  int64(name: string, value: number | bigint, usage: string): Ref<bigint> {
    const v = new Int64Value(value);
    this.#define(v, name, usage, 'int64');
    return v;
  }
  /** The value and the default are in milliseconds. */
  duration(name: string, valueMs: number, usage: string): Ref<number> {
    const v = new DurationValue(valueMs);
    this.#define(v, name, usage, 'duration');
    return v;
  }
  /** zeroString is the text of the type's zero value: a default equal to it is not printed. */
  var(value: Value, name: string, usage: string, zeroString?: string): void {
    this.#define(value, name, usage, 'value', zeroString);
  }

  #fail(msg: string): FlagError {
    this.output.write(msg + '\n');
    this.printUsage();
    return new FlagError(msg);
  }

  /** true when a flag was consumed */
  #parseOne(): boolean {
    if (this.#args.length === 0) return false;
    const s = this.#args[0]!;
    if (s.length < 2 || s[0] !== '-') return false;
    let minuses = 1;
    if (s[1] === '-') {
      minuses++;
      if (s.length === 2) {
        this.#args = this.#args.slice(1);
        return false;
      }
    }
    let name = s.slice(minuses);
    if (name.length === 0 || name[0] === '-' || name[0] === '=') throw this.#fail(`bad flag syntax: ${s}`);
    this.#args = this.#args.slice(1);
    let hasValue = false;
    let value = '';
    const eq = name.indexOf('=', 1);
    if (eq > 0) {
      value = name.slice(eq + 1);
      hasValue = true;
      name = name.slice(0, eq);
    }
    const flag = this.#formal.get(name);
    if (!flag) {
      if (name === 'help' || name === 'h') {
        this.printUsage();
        throw new FlagHelpError();
      }
      throw this.#fail(`flag provided but not defined: -${name}`);
    }
    if (flag.value.isBoolFlag?.()) {
      if (hasValue) {
        try {
          flag.value.set(value);
        } catch (e) {
          throw this.#fail(`invalid boolean value ${diagnosticString(value)} for -${name}: ${(e as Error).message}`);
        }
      } else {
        try {
          flag.value.set('true');
        } catch (e) {
          throw this.#fail(`invalid boolean flag ${name}: ${(e as Error).message}`);
        }
      }
    } else {
      if (!hasValue && this.#args.length > 0) {
        hasValue = true;
        value = this.#args[0]!;
        this.#args = this.#args.slice(1);
      }
      if (!hasValue) throw this.#fail(`flag needs an argument: -${name}`);
      try {
        flag.value.set(value);
      } catch (e) {
        throw this.#fail(`invalid value ${diagnosticString(value)} for flag -${name}: ${(e as Error).message}`);
      }
    }
    this.#actual.set(name, flag);
    return true;
  }

  /** Consumes flags up to the first positional (or "--"); throws after writing the error and the usage. */
  parse(args: readonly string[]): void {
    this.#args = [...args];
    while (this.#parseOne()) {
      // each round consumed one flag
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
      const zero = flag.kind === 'value' ? (flag.zeroString ?? '') : ZERO[flag.kind];
      if (flag.defValue !== zero) {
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
  let name = 'value';
  switch (f.kind) {
    case 'bool':
      name = '';
      break;
    case 'duration':
      name = 'duration';
      break;
    case 'int':
    case 'int64':
      name = 'int';
      break;
    case 'string':
      name = 'string';
      break;
    case 'value':
      if (f.value.isBoolFlag?.()) name = '';
      break;
  }
  return { name, usage };
}

export function subFlags(cli: { readonly stderr: Writer }, name: string): FlagSet {
  return new FlagSet('pf ' + name, cli.stderr);
}

/**
 * Flags may stand anywhere among the positionals; a set without flags stops at the first positional and hands the rest
 * over verbatim. Throws once the set printed the error and usage: the caller exits 2.
 */
export function parseCommandArgs(fs: FlagSet, args: readonly string[]): string[] {
  if (!fs.hasFlags()) {
    fs.parse(args);
    return fs.args();
  }
  const pos: string[] = [];
  let rest = [...args];
  for (;;) {
    const before = rest.length;
    fs.parse(rest);
    const left = fs.args();
    if (left.length === 0) return pos;
    if (left.length === before) {
      pos.push(left[0]!);
      rest = left.slice(1);
    } else {
      rest = left;
    }
  }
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
