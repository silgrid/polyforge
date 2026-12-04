import { AsyncLocalStorage } from 'node:async_hooks';
import { AihubClient, decodeAnswer } from '@polyforge/pf-core/aihub';
import type { HubTransport } from '@polyforge/pf-core/aihub';
import { defaultDaemonSocket, defaultServer, loadConfig, Plan, withEnv, zeroDaemonSettings } from '@polyforge/pf-core/config';
import type { Config } from '@polyforge/pf-core/config';
import { api, cli as wire, decode, marshal, protocol } from '@polyforge/pf-core/contract';
import { PfError, WrappedError } from '@polyforge/pf-core/errors';
import { CliContext, exitCode, FlagSet, parseCommandArgs, renderError, versionJSON } from '@polyforge/pf-cli/kernel';
import type { EngineRequest, EngineResponse, EngineTransport, OpContext, Reader, Verb, Writer } from '@polyforge/pf-cli/kernel';
import { callEngine, ENGINE_TIMEOUT_MS, proxyBase } from '@polyforge/pf-cli/transport';
import { msgAck, msgContacts, msgConversations, msgGroupCreate, msgGroupDelete, msgMessages, msgSend, parseReposJSON, projectsCreate, projectsGet,
  projectsList, projectsMembersAdd, projectsMembersRemove, projectsMembersSetRole, projectsPatch, usersSearch, whoami } from '@polyforge/pf-cli/verbs/admin';
import { cellAdd, cellList, cellRemove, cellRotateKey, verbs as configVerbs } from '@polyforge/pf-cli/verbs/config';
import { answer, override, opsStatus, ParkError, taskList, taskShow } from '@polyforge/pf-cli/verbs/exec';
import { analysisEnqueue, analysisWanted, checkPlacementProject, fileCreate, fileShow, laneFor, stationWorkflowsDir } from '@polyforge/pf-cli/verbs/file';
import { memoryShowWith, queue, readMemory, recall } from '@polyforge/pf-cli/verbs/queue';
import { watchOnce, watchTranscript } from '@polyforge/pf-cli/verbs/watch';
import { verbs as workflowsVerbs } from '@polyforge/pf-cli/verbs/workflows';
import type { Identity } from '@polyforge/pf-station/routes';
import { engineDownText, localRegistry } from './engine-state.ts';
import { createPf, pfArgv, pfOutcome, pfStdin } from './pf-run.ts';
import type { Pf, PfCall, PfResult, PfTranscriptSelection } from './pf-run.ts';

// The station's pf in its own process (polyforge#286 dev.29 F1, plan-arch §4.2–4.3): each PfCall runs the pf library's
// op — the same function `pf` runs — with the station's engine as its transport. The engine requests go to the Router
// in process (router.transport's dispatch), the AIHub business through the same Router's /aihub proxy, so the Cell's
// AIHub key never leaves the station's Cell connection, exactly as for a `pf` over the socket. The local checks `pf`
// makes around an op (a Cell's mapping, a placement, a transcript range) are made here too, in its order, and the
// answer is what `pf --json` would have printed (pf-run.ts pfOutcome over the same stdout/stderr/exit). The verbs whose
// work is the CLI's own over the Host and Cell files (config, init, workflows) have no op: their library verb runs with a
// station-built CliContext whose station requests take the same in-process path. Reach: the user face only — the calls
// carry no token (Identity kind 'user'); a step or task agent reaches the station only over its socket with its token.

/** What the station's pf needs of the engine: its Router's dispatch. */
export interface PfEngine {
  dispatch(req: EngineRequest, identity: Identity): Promise<EngineResponse>;
}

/**
 * `engine`: the running engine's Router, or null while it is not running (each call then answers as `pf` does when no
 * station answers; `down` says why). `env`: the environment pf sees — its config, data dir and socket (pf-run.ts pfEnv);
 * every config path the library derives reads it (pf-core withEnv), never the process's.
 */
export type DirectPfOptions = {
  engine: () => PfEngine | null; down?: () => string | undefined; env: Readonly<Record<string, string | undefined>>; now?: () => Date;
};

/** The context the station's own requests run in: outside any caller's env scope (the station reads its process env). */
const stationScope = AsyncLocalStorage.snapshot();

class Capture implements Writer {
  readonly chunks: Buffer[] = [];
  write(chunk: string | Uint8Array): void {
    this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** A CliContext whose station requests go to the in-process engine (no socket); everything else is the CLI's own. */
class StationCli extends CliContext {
  readonly #face: (profile: string) => EngineTransport;
  readonly #hub: (profile: string, refusal?: Error) => AihubClient;
  #index: Promise<Awaited<ReturnType<CliContext['hostIndex']>>> | null = null;

  constructor(init: ConstructorParameters<typeof CliContext>[0], face: (profile: string) => EngineTransport,
    hub: (profile: string, refusal?: Error) => AihubClient) {
    super(init);
    this.#face = face;
    this.#hub = hub;
  }

  /** Go hostIndex: the station's effective workspace index (GET /profiles), read once. */
  override hostIndex(): ReturnType<CliContext['hostIndex']> {
    this.#index ??= (async () => {
      const raw = await callEngine(this.#face(''), 'GET', '/profiles');
      let out: wire.ProfilesResponse;
      try { out = decode(wire.ProfilesResponse, raw.toString('utf8')); }
      catch (e) { throw new WrappedError('GET /profiles: unreadable answer: ', e); }
      return (out?.index ?? []).map(r => ({ profile: r.profile ?? '', workspace: r.workspace ?? '', projects: r.projects ?? [] }));
    })();
    return this.#index;
  }

  override async aihub(): Promise<AihubClient> {
    const profile = await this.cellProfile();
    return this.resolveErr ? this.#hub('', this.resolveErr) : this.#hub(profile);
  }

  override async engine(): Promise<EngineTransport> {
    const profile = await this.cellProfile();
    const refusal = this.resolveErr;
    return refusal ? { request: () => Promise.reject(refusal) } : this.#face(profile);
  }

  override engineFor(profile: string): EngineTransport {
    return this.#face(profile);
  }
}

/** The verbs that read no config before they run (Go NoConfigLoad); every other verb loads the Host file first. */
const localVerbs = new Set(['config', 'init', 'workflows', 'version']);

/** The command line after `--profile <p> --json`: the verb and its arguments. */
function verbArgs(argv: readonly string[]): string[] {
  const at = argv.indexOf('--json');
  return argv.slice(at + 1);
}

/** The config `pf` runs a local verb with: the defaults, the socket from the environment (Go Run's zero Config). */
function localConfig(): Config {
  return {
    server: defaultServer, apiKey: '', daemonSocket: defaultDaemonSocket(), userID: '', mapping: Plan.empty(), claudeBin: '',
    daemon: zeroDaemonSettings(), summarize: null, memoryPolicy: null, modelSource: '', stepTiers: null,
  };
}

/** A transcript flag out of its range: the DAEMON-400 `pf watch` refuses before any request (verbs_watch transcriptFlagsValid). */
function transcriptRange(selection: PfTranscriptSelection): void {
  if (selection.spawn !== undefined && (selection.step !== undefined || selection.round !== undefined)) {
    throw new PfError('DAEMON-400', "watch: --spawn selects one dispatch; --step/--round select a step's round — not both");
  }
  for (const [name, min, max] of [['round', 1n, 1n << 31n], ['spawn', 1n, 1n << 31n], ['after', 0n, 1n << 62n], ['limit', 1n, 1000n]] as const) {
    const text = selection[name];
    if (text === undefined) continue;
    const value = BigInt(text);
    if (value < min || value > max) throw new PfError('DAEMON-400', `watch: --${name} ${value} is out of range [${min}, ${max}]`);
  }
}

/** The station's pf: every call in this process, through `opts.engine`. */
export function createDirectPf(opts: DirectPfOptions): Pf {
  const { env } = opts;
  const now = opts.now ?? (() => new Date());
  // While the engine does not run: one sentence for every call that needs it (engine-state.ts), the reason in it.
  const notRunning = () => engineDownText(opts.down?.());

  return createPf((call, { cwd, deadline }) => withEnv(env, async (): Promise<PfResult> => {
    const stdout = new Capture();
    const stderr = new Capture();
    const { stdin, secret } = pfStdin(call);
    const exit = await run(call, cwd, deadline, stdout, stderr, stdin ?? '');
    return pfOutcome(stdout.bytes(), stderr.bytes().toString('utf8'), exit, secret);
  }));

  /** The engine transport of one Cell (profile "" = the Host face, or the default Cell). */
  function face(profile: string, deadline: AbortSignal): EngineTransport {
    const identity: Identity = { kind: 'user', profile };
    return {
      request(req) {
        const engine = opts.engine();
        if (!engine) return Promise.reject(new Error(notRunning()));
        const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;
        return stationScope(() => engine.dispatch({ ...req, signal }, identity));
      },
    };
  }

  /** The AIHub client of one Cell: the station's /aihub proxy in process (Go newProxyClient over the socket). */
  function hub(profile: string, deadline: AbortSignal, refusal?: Error): AihubClient {
    const identity: Identity = { kind: 'user', profile };
    const transport: HubTransport = {
      async send(x) {
        if (refusal) throw refusal;
        const engine = opts.engine();
        if (!engine) throw new PfError('DAEMON-410', notRunning());
        const headers: Record<string, string> = {};
        for (let i = 0; i + 1 < x.headers.length; i += 2) headers[x.headers[i]!.toLowerCase()] = x.headers[i + 1]!;
        const signal = AbortSignal.any([x.signal, deadline]);
        const res = await stationScope(() => engine.dispatch({ method: x.method, path: x.requestURI, headers, body: x.body, signal }, identity));
        const answerHeaders = Object.fromEntries(Object.entries(res.headers).map(([name, value]) => [name, [value]]));
        return decodeAnswer(res.status, answerHeaders, Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength), x.gzip);
      },
    };
    return new AihubClient(proxyBase, '', { timeoutMs: ENGINE_TIMEOUT_MS, transport });
  }

  /** Runs one call as `pf --json` would, writing its stdout and stderr; answers its exit status. */
  async function run(call: PfCall, cwd: string, deadline: AbortSignal, stdout: Capture, stderr: Capture, input: string): Promise<number> {
    const argv = verbArgs(pfArgv(call));
    const verb = argv[0]!;
    let cfg = localConfig();
    if (!localVerbs.has(verb) && !call.verb.startsWith('cell ')) {
      try { cfg = loadConfig(''); }
      catch (error) {
        stderr.write(`pf: ${(error as Error).message}\n`);
        return 1;
      }
    }
    const stdinReader: Reader = { readAll: () => Buffer.from(input, 'utf8') };
    const cli = new StationCli({
      cfg, json: true, stdout, stderr, stdin: stdinReader, configPath: '', flagServer: '', flagAPIKey: '', flagSocket: '', flagUser: '',
      flagProfile: 'profile' in call && call.profile ? call.profile : '', env, cwd, now,
    }, profile => face(profile, deadline), (profile, refusal) => hub(profile, deadline, refusal));
    const context = async (): Promise<OpContext> => ({ ...await cli.opContext(), signal: deadline });
    const hostContext = (): OpContext => ({
      hub: hub('', deadline), engine: face('', deadline), profile: '', identity: cli.identity(), env, cwd, now, signal: deadline,
    });
    const emit = (raw: Uint8Array | null) => { if (raw && raw.length) stdout.write(raw); };

    try {
      switch (call.verb) {
        case 'config list': case 'config set': case 'config unset': case 'init':
          return await runVerb(cli, configVerbs, argv);
        case 'workflows': case 'workflows validate': case 'workflows check': case 'workflows show': case 'workflows simulate':
          return await runVerb(cli, workflowsVerbs, argv);
        case 'version':
          stdout.write(`${versionJSON()}\n`);
          return 0;
        case 'cell list':
          // No engine: the registry as the Host and Cell files say it, so Settings can read and fix them (engine-state.ts).
          if (!opts.engine()) stdout.write(localRegistry(notRunning()));
          else emit(await cellList(hostContext(), {}));
          return 0;
        case 'cell add': {
          const { applied } = await cellAdd(hostContext(), { profile: call.profile, server: call.server, apiKey: call.apiKey.trim(), modelSource: call.modelSource });
          if (applied === null) stdout.write(`Cell ${call.profile}: saved; no daemon answers — the Host applies it at its next start\n`);
          else emit(applied);
          return 0;
        }
        case 'cell rotate-key': {
          const r = await cellRotateKey(hostContext(), { profile: call.profile, apiKey: call.apiKey.trim() });
          const outcomes = r.outcomes.map(o => JSON.parse(marshal(wire.ConfigKeyOutcome, o)) as unknown);
          stdout.write(JSON.stringify({ profile: r.profile, path: r.path, hub_user: r.hub_user, status: r.status, ...(r.detail ? { detail: r.detail } : {}), outcomes }));
          return 0;
        }
        case 'cell remove':
          emit((await cellRemove(hostContext(), { profile: call.profile })).raw);
          return 0;
        case 'whoami':
          emit(await whoami(await context()));
          return 0;
        case 'projects list':
          emit(await projectsList(await context(), { showDeactivated: call.showDeactivated ?? false }));
          return 0;
        case 'projects get':
          emit(await projectsGet(await context(), { project: call.project }));
          return 0;
        case 'projects create':
          emit(await projectsCreate(await context(), { name: call.name, description: call.description ?? '' }));
          return 0;
        case 'projects members add':
          emit(await projectsMembersAdd(await context(), { project: call.project, user: call.user, role: call.role }));
          return 0;
        case 'projects members set-role':
          emit(await projectsMembersSetRole(await context(), { project: call.project, user: call.user, role: call.role }));
          return 0;
        case 'projects members remove':
          emit(await projectsMembersRemove(await context(), { project: call.project, users: [call.user] }));
          return 0;
        case 'projects patch': {
          // the list as `--repos-json=-` reads it (names and addresses trimmed, blanks refused), before any request
          const repos = parseReposJSON('-', stdinReader);
          emit(await projectsPatch(await context(), { project: call.project, repos }));
          return 0;
        }
        case 'users search':
          emit(await usersSearch(await context(), { text: call.text }));
          return 0;
        case 'msg contacts': {
          const { plan } = await cli.routedCellMapping();
          stdout.write(marshal(api.ProjectMemberContacts, await msgContacts(await context(), { projects: plan.projects() })));
          return 0;
        }
        case 'msg list':
          emit(await msgConversations(await context()));
          return 0;
        case 'msg history':
          emit(await msgMessages(await context(), { conversation: call.conversation, before: BigInt(call.before), limit: call.limit }));
          return 0;
        case 'msg ack':
          emit((await msgAck(await context(), { conversation: call.conversation, seq: call.seq })).payload);
          return 0;
        case 'msg send':
          emit(await msgSend(await context(), { to: 'to' in call ? call.to : '', conversation_id: 'conversation' in call ? call.conversation : '',
            text: call.text, about_wi: '', reply_to: '' }));
          return 0;
        case 'msg group create':
          emit(await msgGroupCreate(await context(), { name: call.name, members: call.members }));
          return 0;
        case 'msg group delete':
          emit(await msgGroupDelete(await context(), { conversation: call.conversation }));
          return 0;
        case 'recall':
          await checkPlacementProject(cli, 'recall', call.project);
          emit(await recall(await context(), {
            project: call.project, q: call.query ?? '', any: false, type: '', tags: '', limit: call.limit, after: call.after ?? '', sort: call.sort ?? '', writerKind: '',
          }));
          return 0;
        case 'memory show':
          await memoryShowWith(cli, 'memory show', [call.id], async id => readMemory(await context(), id));
          return 0;
        case 'queue':
          // the mapping of the routed Cell is read first: a Cell whose file is gone refuses (DAEMON-404) before any request
          await cli.routedCellMapping();
          emit(await queue(await context(), {
            project: call.project, ready: false, summary: true, status: call.status ?? '', bundle: '', attrs: [], limit: call.limit, after: call.after ?? '',
          }));
          return 0;
        case 'file show':
          cli.bindRef(call.ref);
          emit((await fileShow(await context(), { ref: call.ref, deps: false })).wi);
          return 0;
        case 'file create':
          return await fileCreateCall(cli, context, call, stdout);
        case 'watch':
          cli.bindRef(call.wi);
          stdout.write(marshal(protocol.WatchSnapshot, await watchOnce(await context(), { wi: call.wi, after: 0 })));
          return 0;
        case 'watch transcript': {
          transcriptRange(call.selection);
          cli.bindRef(call.wi);
          const s = call.selection;
          emit(await watchTranscript(await context(), {
            wi: call.wi, step: s.step ?? '', round: BigInt(s.round ?? 0), spawn: BigInt(s.spawn ?? 0), after: BigInt(s.after ?? 0),
            limit: Number(s.limit ?? 200), maxChars: 4000,
          }));
          return 0;
        }
        case 'ops status':
          emit(await opsStatus({ ...await context(), engine: cli.engineFor(call.profile) }));
          return 0;
        case 'task list':
          emit(await taskList(await context()));
          return 0;
        case 'task show':
          emit(await taskShow(await context(), { id: call.id }));
          return 0;
        case 'override': case 'override write': {
          cli.bindRef(call.wi);
          const a = call.verb === 'override write' ? call.action : undefined;
          const res = await override(await context(), {
            wi: call.wi, step: call.verb === 'override write' ? call.step : '', models: a && 'models' in a ? a.models : '',
            clearModels: !!a && 'clearModels' in a, tier: '', clearTier: false, skip: !!a && 'skip' in a, unskip: !!a && 'unskip' in a,
            param: '', clearParam: '', by: '',
          });
          emit(res.raw);
          return 0;
        }
        case 'answer':
          cli.bindRef(call.wi);
          try {
            emit((await answer(await context(), { wi: call.wi, text: call.text })).raw);
          } catch (error) {
            if (!(error instanceof ParkError)) throw error;
            stderr.write(`${error.message}\n`);
            throw error.cause;
          }
          return 0;
      }
    } catch (error) {
      renderError(cli, error);
      return exitCode(error);
    }
  }
}

/** The library verb `pf <verb> …` runs, with the station's CliContext (Go Run's tail: the flags, the verb, its error). */
async function runVerb(cli: StationCli, table: Record<string, Verb>, argv: readonly string[]): Promise<number> {
  const verb = table[argv[0]!]!;
  const fs = new FlagSet(`pf ${argv[0]}`, cli.stderr);
  verb.setup(fs);
  let pos: string[];
  try { pos = parseCommandArgs(fs, argv.slice(1)); }
  catch { return 2; }
  try { await verb.run(cli, fs, pos); }
  catch (error) {
    renderError(cli, error);
    return exitCode(error);
  }
  return 0;
}

/**
 * `pf file create --project=<p> --goal=<g> [--bundle=<b>] --content=-` (create.ts runCreate): placed, filed, and — for a
 * fresh execution ticket whose lane wants it — its analysis asked for (the notice on stderr, as pf writes it).
 */
async function fileCreateCall(cli: StationCli, context: () => Promise<OpContext>, call: Extract<PfCall, { verb: 'file create' }>,
  stdout: Capture): Promise<number> {
  await checkPlacementProject(cli, 'file create', call.project);
  if (!call.goal) throw new Error('file create: --goal is required (or use --stdin with a full JSON body)');
  const req = { project: call.project, goal: call.goal, content: call.content, ...(call.bundle ? { bundle_name: call.bundle } : {}) };
  const ctx = await context();
  const raw = await fileCreate(ctx, { req });
  if (raw.length) stdout.write(raw);
  let id = '';
  try { id = (JSON.parse(raw.toString('utf8')) as { id?: unknown }).id as string ?? ''; } catch { id = ''; }
  if (id === '' || typeof id !== 'string' || !call.bundle) return 0;
  const dir = await stationWorkflowsDir(cli);
  let lane = null;
  if (dir !== null) {
    try { lane = laneFor(dir, (await cli.routedCellMapping()).plan, call.project, call.bundle); }
    catch { lane = null; }
  }
  if (!analysisWanted(lane, req)) return 0;
  // the notice pf prints about it goes to stderr: no part of the answer
  await analysisEnqueue(ctx, { wiID: id, project: call.project });
  return 0;
}
