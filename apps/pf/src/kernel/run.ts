import { withEnv } from '@polyforge/settings';
import { envelopeLine } from '@polyforge/contract/host';
import { asPfError, errorText, exitCode } from '@polyforge/kernel';
import { CliContext, type Reader } from './context.ts';
import { commands, helpTopicExtensions, lookupCommand, printCommandUsage, printExtensions, printUsage, ExitStatus, VerbMissingError, type Command, type Verb } from './command.ts';
import { FlagHelpError, FlagSet, parseCommandArgs, type Writer } from './flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { butlerRefusal, profileFlagRefusal, stepRefusal, taskRefusal } from './stepctx.ts';
import { stepWorkItem, taskProcessID } from '@polyforge/execution';
import { hasHelpPage, isStaticTopic, readHelpPage } from './help-pages.ts';
import { printHelpHere } from './help-here.ts';
import { version, versionJSON } from './version.ts';

export interface RunIO {
  stdin: Reader;
  stdout: Writer;
  stderr: Writer;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
}

export interface RunOptions {
  commands?: readonly Command[];
}

export function run(argv: readonly string[], io: RunIO, opts: RunOptions = {}): Promise<number> {
  return withEnv(io.env, () => runIn(argv, io, opts));
}

const isHelp = (word: string | undefined): boolean => word === '--help' || word === '-h';

type HelpIO = Pick<CliContext, 'json' | 'stdout' | 'stderr'> & { table: readonly Command[] };

function printFullHelp({ stdout, stderr }: HelpIO, name: string): number {
  const page = readHelpPage(name);
  if (page === undefined) {
    stderr.write(`pf: help: there is no full help page for ${name}; run \`pf help ${name}\` for its usage\n`);
    return 1;
  }
  stdout.write(page);
  return 0;
}

async function printCommandHelp(io: HelpIO, name: string): Promise<number> {
  try {
    const code = await printCommandUsage(io.stdout, name, io.table);
    if (hasHelpPage(name)) io.stdout.write(`\nFull usage: pf help ${name} --full\n`);
    return code;
  } catch (e) {
    renderError(io, e);
    return e instanceof VerbMissingError ? 2 : exitCode(e);
  }
}

async function runHelp(io: HelpIO, words: readonly string[], context: () => CliContext): Promise<number> {
  if (words[0] === 'here') return printHelpHere(context(), words.slice(1));
  const names = words.filter((word) => word !== '--full');
  if (names.length !== 1 || isHelp(names[0])) {
    printUsage(io.stdout, io.table);
    return 0;
  }
  const name = names[0]!;
  const full = words.includes('--full');
  if (name === helpTopicExtensions && !full) {
    printExtensions(io.stdout);
    return 0;
  }
  const command = lookupCommand(name, io.table);
  if (command) return full ? printFullHelp(io, command.name) : printCommandHelp(io, command.name);
  if (isStaticTopic(name)) return printFullHelp(io, name);
  io.stdout.write(`pf: unknown command ${diagnosticString(name)}\n`);
  return 2;
}

async function runIn(argv: readonly string[], io: RunIO, opts: RunOptions): Promise<number> {
  const table = opts.commands ?? commands;
  const { stdout, stderr, env } = io;
  const gfs = new FlagSet('pf', stderr);
  gfs.usage = () => printUsage(stderr, table);
  const jsonFlag = gfs.bool('json', false, 'machine-readable output (server JSON as-is)');
  const cfgFlag = gfs.string('config', '', 'config file (default ~/.config/polyforge/config.toml)');
  const serverFlag = gfs.string('server', '', "refused: a Cell's AIHub connection is configured, never overridden per command");
  const apiKeyFlag = gfs.string('api-key', '', "refused: a Cell's AIHub credential is configured, never overridden per command");
  const socketFlag = gfs.string('socket', '', 'daemon unix socket (env PF_DAEMON_SOCKET)');
  const userFlag = gfs.string('user', '', 'caller user id, e.g. for answer.answered_by (env PF_USER_ID)');
  const profileFlag = gfs.string('profile', '', 'the Cell (profile) a Cell-scoped command targets (env PF_PROFILE; else the Cell the command\'s project is bound to, in this workspace first; else the cwd\'s mapped Cell; else default)');
  const versionFlag = gfs.bool('version', false, 'print version and exit');
  try {
    gfs.parse(argv);
  } catch (e) {
    if (!(e instanceof FlagHelpError)) return 2;
    printUsage(stdout, table);
    return 0;
  }
  if (versionFlag.value) {
    stdout.write((jsonFlag.value ? versionJSON() : version) + '\n');
    return 0;
  }
  const given = gfs.args();
  const dash = given.indexOf('--');
  const own = given.slice(0, dash < 0 ? undefined : dash), rest = given.slice(own.length);
  const named = own.findIndex(arg => /^--?profile(?:=|$)/.test(arg));
  if (named >= 0) {
    try { gfs.parse(own.splice(named, own[named]!.includes('=') ? 1 : 2)); } catch { return 2; }
  }
  const json = jsonFlag.value || own.includes('--json');
  const args = [...own.filter(arg => arg !== '--json'), ...rest];
  if (args.length === 0) {
    printUsage(stderr, table);
    return 2;
  }
  const context = () => new CliContext({
    json, stdout, stderr, stdin: io.stdin, configPath: cfgFlag.value,
    flagSocket: socketFlag.value, flagUser: userFlag.value,
    flagProfile: profileFlag.value, env, cwd: io.cwd, now: io.now,
  });
  const helpIO = { json, stdout, stderr, table };
  if (args[0] === 'help') return runHelp(helpIO, args.slice(1), context);
  const cmd = lookupCommand(args[0]!, table);
  if (!cmd) {
    stderr.write(`pf: unknown command ${diagnosticString(args[0]!)} (see \`pf help\`)\n`);
    return 2;
  }
  const words = args.slice(1, args.length - rest.length);
  if (isHelp(words[0]) || (isHelp(words.at(-1)) && !words.at(-2)!.startsWith('-'))) return printCommandHelp(helpIO, cmd.name);

  const taskID = taskProcessID(env);
  if (taskID !== '' && stepWorkItem(env) === '') {
    const err = taskRefusal(cmd, args, env);
    if (err) {
      renderError({ json, stderr }, err);
      return exitCode(err);
    }
  }

  const cli = context();
  if (!cmd.noConfigLoad) {
    try {
      void cli.config;
    } catch (e) {
      stderr.write(`pf: ${(e as Error).message}\n`);
      return 1;
    }
  }
  const wi = stepWorkItem(env);
  if (wi !== '') {
    const err = stepRefusal(cmd, env, args.slice(1));
    if (err) {
      renderError(cli, err);
      return exitCode(err);
    }
    cli.step = wi;
  }
  const butler = butlerRefusal(cmd, args.slice(1), env);
  if (butler) {
    renderError(cli, butler);
    return exitCode(butler);
  }
  const override = refuseConnectionOverride(cmd, serverFlag.value, apiKeyFlag.value, args.slice(1), env);
  if (override) {
    renderError(cli, override);
    return exitCode(override);
  }
  warnInheritedConnectionEnv(cmd, stderr, env);
  if (cli.step === '') cli.task = taskID;
  if ((cli.step !== '' || cli.task !== '') && profileFlag.value !== '') {
    const err = profileFlagRefusal(profileFlag.value);
    renderError(cli, err);
    return exitCode(err);
  }

  let verb: Verb;
  try {
    verb = await cmd.load();
  } catch (e) {
    renderError(cli, e);
    return e instanceof VerbMissingError ? 2 : exitCode(e);
  }
  const fs = new FlagSet('pf ' + cmd.name, stderr);
  verb.setup(fs);
  let pos: string[];
  try {
    pos = parseCommandArgs(fs, args.slice(1));
  } catch (e) {
    return e instanceof FlagHelpError ? printCommandHelp(helpIO, cmd.name) : 2;
  }
  try {
    await verb.run(cli, fs, pos);
  } catch (e) {
    if (e instanceof ExitStatus) return e.code;
    if (e instanceof FlagHelpError) return printCommandHelp(helpIO, cmd.name);
    renderError(cli, e);
    return exitCode(e);
  }
  return 0;
}


export function renderError(cli: Pick<CliContext, 'json' | 'stderr'>, err: unknown): void {
  const ae = asPfError(err);
  if (ae !== null) {
    if (cli.json) {
      cli.stderr.write(envelopeLine(ae.toAPIError()));
      return;
    }
    cli.stderr.write(`pf: ${ae.message}\n`);
    return;
  }
  cli.stderr.write(`pf: ${errorText(err)}\n`);
}

const localRepairVerbs = ['doctor', 'version'];

function inheritedConnectionEnv(env: RunIO['env']): string[] {
  return ['PF_SERVER', 'PF_API_KEY'].filter((k) => (env[k] ?? '') !== '');
}

function warnInheritedConnectionEnv(cmd: Command, stderr: Writer, env: RunIO['env']): void {
  const set = inheritedConnectionEnv(env);
  if (set.length === 0 || !localRepairVerbs.includes(cmd.name)) return;
  stderr.write(`pf ${cmd.name}: ignoring the inherited ${set.join(' and ')} — a Cell's connection comes only from its config file, and this local command dials no address from the environment (unset it to silence this notice)\n`);
}

function refuseConnectionOverride(cmd: Command, server: string, apiKey: string, verbArgs: readonly string[], env: RunIO['env']): Error | null {
  const named: string[] = [];
  if (server !== '') named.push('--server');
  if (apiKey !== '') named.push('--api-key');
  for (const a of verbArgs) {
    const trimmed = a.replace(/^-+/, '');
    const eq = trimmed.indexOf('=');
    const name = eq >= 0 ? trimmed.slice(0, eq) : trimmed;
    if (a.startsWith('-') && (name === 'server' || name === 'api-key') && !named.includes('--' + name)) named.push('--' + name);
  }
  if (!localRepairVerbs.includes(cmd.name)) named.push(...inheritedConnectionEnv(env));
  if (named.length === 0) return null;
  const list = named.join(', ');
  return new Error(`${list} refused: a Cell's AIHub server and api key come from its config file and every business call goes through the daemon to that Cell — configure the Cell in the host page's 设置 › AIHub instead, unset ${list}, and retry; nothing was sent`);
}
