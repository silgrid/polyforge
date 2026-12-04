// flag.ts — Go's flag package as the pf CLI uses it (polyforge#286 dev.29
// C0; Go: the standard library's flag, go1.26, ContinueOnError): `-x` and
// `--x`, `-x=v`, `-x v` (a bool takes no separate value), `--` ends the
// flags, parsing stops at the first positional; the same error lines
// ("flag provided but not defined: -x", "flag needs an argument: -x",
// "invalid value %q for flag -%s: %v", "bad flag syntax: %s") written to
// the set's output followed by its usage, -h/-help answering ErrHelp; and
// PrintDefaults' exact layout. parseCommandArgs is cli.go's interleaving
// of flags and positionals.

/** The set's output sink (Go: io.Writer). */
export interface Writer {
  write(chunk: string | Uint8Array): unknown;
}

/** flag.ErrHelp: -h or -help was given and the set defines neither. */
export class FlagHelpError extends Error {
  constructor() {
    super('flag: help requested');
    this.name = 'FlagHelpError';
  }
}

/** A flag's value (Go: flag.Value + flag.Getter). set throws an Error whose message is the reason Go's Set returns. */
export interface Value {
  string(): string;
  set(s: string): void;
  /** Go's boolFlag: true = the flag takes no separate argument */
  isBoolFlag?(): boolean;
}

/** The Go type behind a flag, for PrintDefaults' type name and zero-value test. */
export type FlagKind = 'bool' | 'string' | 'int' | 'int64' | 'duration' | 'value';

/** One defined flag (Go: flag.Flag). */
export interface Flag {
  name: string;
  usage: string;
  value: Value;
  /** the default as text (Go: DefValue = Value.String() at definition) */
  defValue: string;
  kind: FlagKind;
  /** for kind 'value': the String() of the type's zero value (Go's isZeroValue); default "" */
  zeroString?: string;
}

/** A defined flag's live value (Go: the pointer a Bool/String/... definition answers). */
export interface Ref<T> {
  readonly value: T;
}

/** flag.FlagSet with ContinueOnError. */
export class FlagSet {
  readonly name: string;
  output: Writer;
  /** Go: FlagSet.Usage; null = the default ("Usage of <name>:" + PrintDefaults) */
  usage: (() => void) | null = null;

  constructor(name: string, output: Writer) {
    this.name = name;
    this.output = output;
  }

  bool(name: string, value: boolean, usage: string): Ref<boolean> {
    throw new Error('unimplemented: FlagSet.bool');
  }
  string(name: string, value: string, usage: string): Ref<string> {
    throw new Error('unimplemented: FlagSet.string');
  }
  /** Go's Int: strconv.ParseInt(s, 0, 64) (0x/0o/0b prefixes, underscores) */
  int(name: string, value: number, usage: string): Ref<number> {
    throw new Error('unimplemented: FlagSet.int');
  }
  /** Go's Int64 (as a number: values beyond 2^53 lose precision) */
  int64(name: string, value: number, usage: string): Ref<number> {
    throw new Error('unimplemented: FlagSet.int64');
  }
  /** Go's Duration (time.ParseDuration); the value in milliseconds, the default given in milliseconds */
  duration(name: string, valueMs: number, usage: string): Ref<number> {
    throw new Error('unimplemented: FlagSet.duration');
  }
  /** Go's Var: a custom Value; zeroString = String() of the type's zero value (PrintDefaults' "(default …)" test) */
  var(value: Value, name: string, usage: string, zeroString?: string): void {
    throw new Error('unimplemented: FlagSet.var');
  }

  /** Go's Parse: consumes flags up to the first positional (or "--"); an error has already been written with the usage. */
  parse(args: readonly string[]): void {
    throw new Error('unimplemented: FlagSet.parse');
  }
  /** the arguments left after parse */
  args(): string[] {
    throw new Error('unimplemented: FlagSet.args');
  }
  lookup(name: string): Flag | undefined {
    throw new Error('unimplemented: FlagSet.lookup');
  }
  /** every defined flag, sorted by name */
  visitAll(fn: (f: Flag) => void): void {
    throw new Error('unimplemented: FlagSet.visitAll');
  }
  /** every flag set on the command line, sorted by name */
  visit(fn: (f: Flag) => void): void {
    throw new Error('unimplemented: FlagSet.visit');
  }
  /** cli.go flagChanged: the flag was set on the command line */
  changed(name: string): boolean {
    throw new Error('unimplemented: FlagSet.changed');
  }
  hasFlags(): boolean {
    throw new Error('unimplemented: FlagSet.hasFlags');
  }
  printDefaults(): void {
    throw new Error('unimplemented: FlagSet.printDefaults');
  }
  /** the usage: this.usage, else "Usage of <name>:\n" + printDefaults */
  printUsage(): void {
    throw new Error('unimplemented: FlagSet.printUsage');
  }
}

/** Go's flag.UnquoteUsage: the back-quoted name (or the type name) and the usage without the quotes. */
export function unquoteUsage(f: Flag): { name: string; usage: string } {
  throw new Error('unimplemented: unquoteUsage');
}

/**
 * cli.go parseCommandArgs: a verb whose set defines flags takes them
 * anywhere among the positionals; a flag-less set stops at the first
 * positional and hands the rest over verbatim. Throws (the set already
 * printed the error and usage) — the caller exits 2.
 */
export function parseCommandArgs(fs: FlagSet, args: readonly string[]): string[] {
  throw new Error('unimplemented: parseCommandArgs');
}

/** cli.go optString: a string flag that records whether it was given (PATCH semantics). */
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
  /** the value when given, else undefined (Go's Ptr()) */
  ptr(): string | undefined {
    return this.isSet ? this.val : undefined;
  }
}

/** cli.go stringList: a repeatable string flag. */
export class StringList implements Value {
  readonly items: string[] = [];
  string(): string {
    return this.items.join(',');
  }
  set(s: string): void {
    this.items.push(s);
  }
}

/** cli.go kvList: repeatable key=value flags in declaration order. */
export class KVList implements Value {
  readonly items: { key: string; value: string }[] = [];
  string(): string {
    return this.items.map((kv) => kv.key + '=' + kv.value).join(',');
  }
  set(s: string): void {
    throw new Error('unimplemented: KVList.set');
  }
}
