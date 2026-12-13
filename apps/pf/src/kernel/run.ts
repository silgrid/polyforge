// run.ts — one pf invocation (polyforge#286 dev.29 C0; Go:
// internal/polyforge/cli/cli.go Run, exitCode, renderError,
// refuseConnectionOverride, warnInheritedConnectionEnv). Exit codes:
// 0 success; 1 a client-class failure (local validation, a sub-action's
// flag or argument error, a 4xx answer, a transport failure); 2 a
// server-class failure (a 5xx answer), an unknown verb, and a parse error
// of the global or the verb's own flag set.

import { defaultDaemonSocket, defaultServer, loadConfig, withEnv, zeroDaemonSettings, type Config } from '../../../../packages/settings/src/index.ts';
import { Plan } from '../../../../packages/workspace/src/index.ts';
import { envelopeLine } from '../../../../packages/contract/index.ts';
import { asPfError, errorText } from '@polyforge/kernel';
import { CliContext, type Reader } from './context.ts';
import { commands, helpTopicExtensions, lookupCommand, printCommandUsage, printExtensions, printUsage, ExitStatus, VerbMissingError, type Command, type Verb } from './command.ts';
import { FlagSet, parseCommandArgs, type Writer } from './flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { butlerRefusal, profileFlagRefusal, stepRefusal, stepWorkItem, taskProcessID, taskRefusal } from './stepctx.ts';
import { version, versionJSON } from './version.ts';

/** The process I/O and environment a run sees (the binary: fds 0/1/2, process.env, process.cwd()). */
export interface RunIO {
  stdin: Reader;
  stdout: Writer;
  stderr: Writer;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
}

/** Test seams: the verb table (default: the kernel's). */
export interface RunOptions {
  commands?: readonly Command[];
}

/**
 * cli.go Run: argv without the program name → the exit code. Every path the
 * invocation derives (cli.toml, the data dir, the default daemon socket, a
 * workspace key's ~) comes from io.env, never from the hosting process's
 * environment (settings withEnv; an in-process run reads only what it is given).
 */
export function run(argv: readonly string[], io: RunIO, opts: RunOptions = {}): Promise<number> {
  return withEnv(io.env, () => runIn(argv, io, opts));
}

async function runIn(argv: readonly string[], io: RunIO, opts: RunOptions): Promise<number> {
  const table = opts.commands ?? commands;
  const { stdout, stderr, env } = io;
  const gfs = new FlagSet('pf', stderr);
  gfs.usage = () => printUsage(stderr, table);
  const jsonFlag = gfs.bool('json', false, 'machine-readable output (server JSON as-is)');
  const cfgFlag = gfs.string('config', '', 'config file (default ~/.config/polyforge/cli.toml)');
  const serverFlag = gfs.string('server', '', "refused: a Cell's AIHub connection is configured, never overridden per command");
  const apiKeyFlag = gfs.string('api-key', '', "refused: a Cell's AIHub credential is configured, never overridden per command");
  const socketFlag = gfs.string('socket', '', 'daemon unix socket (env PF_DAEMON_SOCKET)');
  const userFlag = gfs.string('user', '', 'caller user id, e.g. for answer.answered_by (env PF_USER_ID)');
  const profileFlag = gfs.string('profile', '', 'the Cell (profile) a Cell-scoped command targets (env PF_PROFILE; else the cwd\'s mapped Cell — in a directory several Cells map, the one mapping the command\'s project — else default)');
  const versionFlag = gfs.bool('version', false, 'print version and exit');
  try {
    gfs.parse(argv);
  } catch {
    return 2;
  }
  if (versionFlag.value) {
    stdout.write((jsonFlag.value ? versionJSON() : version) + '\n');
    return 0;
  }
  const args = gfs.args();
  if (args.length === 0) {
    printUsage(stderr, table);
    return 2;
  }
  if (args[0] === 'help') {
    if (args.length === 2 && args[1] === helpTopicExtensions) {
      printExtensions(stdout);
      return 0;
    }
    if (args.length === 2) {
      try {
        return await printCommandUsage(stdout, args[1]!, table);
      } catch (e) {
        renderError({ json: jsonFlag.value, stderr }, e);
        return e instanceof VerbMissingError ? 2 : exitCode(e);
      }
    }
    printUsage(stdout, table);
    return 0;
  }
  const cmd = lookupCommand(args[0]!, table);
  if (!cmd) {
    stderr.write(`pf: unknown command ${diagnosticString(args[0]!)} (see \`pf help\`)\n`);
    return 2;
  }

  // a task agent's verbs are refused before the config read and any wire call
  const taskID = taskProcessID(env);
  if (taskID !== '' && stepWorkItem(env) === '') {
    const err = taskRefusal(cmd, args, env);
    if (err) {
      renderError({ json: jsonFlag.value, stderr }, err);
      return exitCode(err);
    }
  }

  let cfg: Config = {
    server: defaultServer, apiKey: '', daemonSocket: defaultDaemonSocket(), userID: '', mapping: Plan.empty(), claudeBin: '',
    daemon: zeroDaemonSettings(), memoryPolicy: null, retiredModelLine: 0, stepTiers: null,
  };
  if (!cmd.noConfigLoad) {
    try {
      cfg = loadConfig(cfgFlag.value);
    } catch (e) {
      stderr.write(`pf: ${(e as Error).message}\n`);
      return 1;
    }
  }
  if (socketFlag.value !== '') cfg.daemonSocket = socketFlag.value;
  if (userFlag.value !== '') cfg.userID = userFlag.value;

  const cli = new CliContext({
    cfg, json: jsonFlag.value, stdout, stderr, stdin: io.stdin, configPath: cfgFlag.value,
    flagServer: serverFlag.value, flagAPIKey: apiKeyFlag.value, flagSocket: socketFlag.value, flagUser: userFlag.value,
    flagProfile: profileFlag.value, env, cwd: io.cwd, now: io.now,
  });
  const wi = stepWorkItem(env);
  if (wi !== '') {
    const err = stepRefusal(cmd, env, args[1]);
    if (err) {
      renderError(cli, err);
      return exitCode(err);
    }
    // no key, and an unresolvable server: nothing reaches aihub directly
    cli.step = wi;
    cli.cfg.apiKey = '';
    cli.cfg.server = 'http://step-mode.invalid';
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
  if (taskID !== '' && cli.step === '') {
    cli.task = taskID;
    cli.cfg.apiKey = '';
    cli.cfg.server = 'http://task-mode.invalid';
  }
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
    const tail = args.slice(1);
    // A bare --events follows the bus; --events N still limits a snapshot.
    if (cmd.name === 'watch') {
      const at = tail.indexOf('--events');
      if (at >= 0 && !/^-?\d+$/.test(tail[at + 1] ?? '')) tail[at] = '--events=stream';
    }
    pos = parseCommandArgs(fs, tail);
  } catch {
    return 2;
  }
  try {
    await verb.run(cli, fs, pos);
  } catch (e) {
    if (e instanceof ExitStatus) return e.code;
    renderError(cli, e);
    return exitCode(e);
  }
  return 0;
}

/** cli.go exitCode: 2 for a PfError whose code is 5xx, else 1. */
export function exitCode(err: unknown): number {
  const ae = asPfError(err);
  return ae !== null && ae.httpStatus >= 500 ? 2 : 1;
}

/** cli.go renderError: "pf: CODE: detail" / "pf: <message>"; under --json a PfError is its envelope line instead. */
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

/** cli.go localRepairVerbs: the local verbs that ignore an inherited PF_SERVER/PF_API_KEY with a notice. */
export const localRepairVerbs: readonly string[] = ['config', 'profile', 'doctor', 'init', 'migrate', 'version'];

/** cli.go inheritedConnectionEnv: the retired connection variables set (names only). */
function inheritedConnectionEnv(env: RunIO['env']): string[] {
  return ['PF_SERVER', 'PF_API_KEY'].filter((k) => (env[k] ?? '') !== '');
}

/** cli.go warnInheritedConnectionEnv: the one notice of a local repair verb run under an inherited PF_SERVER/PF_API_KEY. */
function warnInheritedConnectionEnv(cmd: Command, stderr: Writer, env: RunIO['env']): void {
  const set = inheritedConnectionEnv(env);
  if (set.length === 0 || !localRepairVerbs.includes(cmd.name)) return;
  stderr.write(`pf ${cmd.name}: ignoring the inherited ${set.join(' and ')} — a Cell's connection comes only from its config file, and this local command dials no address from the environment (unset it to silence this notice)\n`);
}

/** cli.go refuseConnectionOverride: --server/--api-key on every verb, PF_SERVER/PF_API_KEY but on the local repair verbs. */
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
  return new Error(`${list} refused: a Cell's AIHub server and api key come from its config file and every business call goes through the daemon to that Cell — configure the Cell instead (\`pf [--profile NAME] config set server <url>\` and \`printf %s "$KEY" | pf [--profile NAME] config set api_key\`, or add the Cell in the host page's 设置 › AIHub), unset ${list}, and retry; nothing was sent`);
}
