import { socket as routes } from '@polyforge/contract';
// context.ts — one pf invocation's resolved configuration, I/O and Cell
// routing (polyforge#286 dev.29 C0; Go: internal/polyforge/cli/cli.go
// Context, aihub(), daemon(), cellProfile() and profile.go's resolver).
//
// The resolver, first hit wins: --profile → PF_PROFILE → the cwd match in
// the Host's EFFECTIVE workspace index (GET /profiles on the station) →
// default. An unreadable index fails closed (DAEMON-410, nothing sent); an
// ambiguous cwd is DAEMON-400 naming the candidates. A verb binds the
// project it names (bindProject/bindRef) before its first Cell-scoped
// request; the resolution is made once per invocation, when the verb first
// asks for a client (aihub(), engine() or opContext()).
//
// Every station request of an invocation goes through its StationLink: the
// station socket for the CLI (socketLink), the station's own dispatcher for
// the workstation service, which runs these verbs in its process. A copy
// routed to one Cell (forCell) keeps its invocation's link.

import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import { AmbiguousCwdError, candidates, hubFileName, DefaultProfile, HostFileName, matchCwd, unknownProfileDetail, validName, type CwdCandidate, type IndexEntry } from '@polyforge/hub';
import { defaultConfigPath, HostSet, loadHubFile, loadFileConfig, type Config } from '../../../../packages/settings/src/index.ts';
import { type Plan } from '../../../../packages/workspace/src/index.ts';
import { cli, decode, ERROR_CODES } from '../../../../packages/contract/index.ts';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import { stationClient, INDEX_TIMEOUT_MS, newProxyClient, udsTransport } from '../transport/index.ts';
import type { Writer } from './flag.ts';
import type { EngineTransport, OpContext, OpIdentity } from './op.ts';
import { version } from './version.ts';
import { previewSource } from '../shared/watch.ts';
import { workCalls } from '../shared/work.ts';
import { stationToken } from './stepctx.ts';

/** Profile sources, in resolution order. */
export const ProfileSourceFlag = 'flag';
export const ProfileSourceEnv = 'env';
export const ProfileSourceCwd = 'cwd';
export const ProfileSourceDisk = 'disk';
export const ProfileSourceDefault = 'default';

/** One resolved profile and where it came from (Go: Resolution). */
export interface Resolution {
  profile: string;
  source: string;
}

/** The invocation's stdin (Go: io.Reader): fd 0 in the binary, a buffer in tests. */
export interface Reader {
  /** the whole input (Go: io.ReadAll) */
  readAll(): Buffer;
  /** the file descriptor when the input is a real file/tty (Go: ctx.Stdin.(*os.File)); undefined otherwise */
  fd?: number;
}

/** Where one station request goes: the socket (with the invocation's token), a refusal to answer before any send, a time limit. */
export interface StationRoute {
  socket: string;
  /** Authorization: Bearer (PF_STEP_TOKEN / PF_TASK_TOKEN; "" = the user face) */
  token: string;
  /** the resolver's fail-closed answer: every request answers it before anything is sent */
  refusal?: Error | null;
  /** the request's time limit (default the transport's) */
  timeoutMs?: number;
}

/**
 * How an invocation reaches the station: its pf face for a Cell (profile "" = the Host face, or the default Cell —
 * no X-PF-Profile) and the AIHub client of a Cell through the station's /aihub proxy.
 */
export interface StationLink {
  engine(profile: string, route: StationRoute): EngineTransport;
  hub(profile: string, route: StationRoute): AihubClient;
}

/** The CLI's link: the station socket (Go: NewDaemonClient, newProxyClient). */
export const socketLink: StationLink = {
  engine: (profile, r) => udsTransport({ socket: r.socket, profile, token: r.token, refusal: r.refusal, timeoutMs: r.timeoutMs }),
  hub: (profile, r) => newProxyClient(r.socket, profile, { token: r.token, refusal: r.refusal }),
};

/** What Run hands a CliContext (Go: Run's locals). */
export interface CliInit {
  cfg: Config;
  json: boolean;
  stdout: Writer;
  stderr: Writer;
  stdin: Reader;
  configPath: string;
  flagServer: string;
  flagAPIKey: string;
  flagSocket: string;
  flagUser: string;
  flagProfile: string;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
  /** how the invocation reaches the station (default socketLink) */
  link?: StationLink;
}

/** One invocation's read of the station's effective index (Go: hostIndexRead). */
interface IndexRead {
  rows: IndexEntry[];
  err: Error | null;
}

/** indexUnreadable (profile.go:165, the remedy reworded for dev.29): the Cell is unknown, nothing is sent (DAEMON-410). */
export function indexUnreadable(cause: Error): PfError {
  return new PfError(ERROR_CODES.ErrDaemonGone, `the Host's effective workspace index could not be read (GET /profiles: ${cause.message}), so this command's Cell is unknown and nothing was sent — start or repair the station (the host's service manager runs it) and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init) work without it`);
}

/** Go projectOfRef: the project of a <project>#<seq> or <project>-<seq> reference ("" for a wi_ id or any other shape). */
export function projectOfRef(ref: string): string {
  ref = ref.trim();
  if (ref === '' || ref.startsWith('wi_')) return '';
  for (const sep of ['#', '-']) {
    const i = ref.lastIndexOf(sep);
    if (i <= 0 || i === ref.length - 1) continue;
    const tail = ref.slice(i + 1);
    // strconv.ParseUint(tail, 10, 63)
    if (/^[0-9]+$/.test(tail) && BigInt(tail) < 1n << 63n) return ref.slice(0, i);
  }
  return '';
}

/** One invocation (Go: cli.Context). */
export class CliContext {
  readonly version = version;
  readonly previewSource = previewSource;
  cfg: Config;
  /** --json: machine output, server JSON as-is */
  readonly json: boolean;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly stdin: Reader;
  /** the raw --config ("" = the default location) */
  readonly configPath: string;
  readonly flagServer: string;
  readonly flagAPIKey: string;
  readonly flagSocket: string;
  readonly flagUser: string;
  readonly flagProfile: string;
  /** the work item of the step this runs in ("" = not a step; stepctx) */
  step = '';
  /** the task id of the task agent this runs in ("" = not a task) */
  task = '';
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly now: () => Date;
  /** how this invocation reaches the station */
  readonly link: StationLink;
  #resolved: Resolution | null = null;
  #resolveErr: Error | null = null;
  #projectHint = '';
  #ambiguity: AmbiguousCwdError | null = null;
  #index: IndexRead | null = null;

  constructor(init: CliInit) {
    this.cfg = init.cfg;
    this.json = init.json;
    this.stdout = init.stdout;
    this.stderr = init.stderr;
    this.stdin = init.stdin;
    this.configPath = init.configPath;
    this.flagServer = init.flagServer;
    this.flagAPIKey = init.flagAPIKey;
    this.flagSocket = init.flagSocket;
    this.flagUser = init.flagUser;
    this.flagProfile = init.flagProfile;
    this.env = init.env;
    this.cwd = init.cwd;
    this.now = init.now ?? (() => new Date());
    this.link = init.link ?? socketLink;
  }

  /** The caller (identity of the OpContext). */
  identity(): OpIdentity {
    return { user: this.cfg.userID, step: this.step, task: this.task };
  }

  /** the token the process carries (PF_STEP_TOKEN / PF_TASK_TOKEN; "" = the user face) */
  #token(): string {
    return stationToken(this.env);
  }

  // ---- the Cell resolver (Go: profile.go) ----------------------------------

  /** Go bindProject: the project the invocation names, the resolver's cwd hint; the first bound wins, "" binds nothing. */
  bindProject(project: string): void {
    const p = project.trim();
    if (p !== '' && this.#projectHint === '') this.#projectHint = p;
  }
  /** Go bindRef: binds the project of a <project>#<seq> or <project>-<seq> reference (a wi_ id binds nothing). */
  bindRef(ref: string): void {
    this.bindProject(projectOfRef(ref));
  }
  /** Go ambiguousCwd: DAEMON-400 naming the candidates; they are kept for the over-every-Cell verbs. */
  #ambiguousCwd(err: unknown): PfError {
    if (err instanceof AmbiguousCwdError) this.#ambiguity = err;
    return new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
  }
  /** Go resolveProfile: allowDisk lets a local verb match the cwd against the files on disk when no station answers. */
  async resolveProfile(allowDisk: boolean): Promise<Resolution> {
    const flag = this.flagProfile.trim();
    if (flag !== '') {
      const bad = validName(flag);
      if (bad !== '') throw new Error(bad);
      return { profile: flag, source: ProfileSourceFlag };
    }
    const envP = (this.env.PF_PROFILE ?? '').trim();
    if (envP !== '') {
      const bad = validName(envP);
      if (bad !== '') throw new Error(bad);
      return { profile: envP, source: ProfileSourceEnv };
    }
    const cwd = this.cwd;
    let idx: IndexEntry[] | null = null;
    let idxErr: Error | null = null;
    try {
      idx = await this.hostIndex();
    } catch (e) {
      idxErr = e as Error;
    }
    if (idx !== null) {
      let p: string | null;
      try {
        p = matchCwd(idx, cwd, this.#projectHint);
      } catch (e) {
        throw this.#ambiguousCwd(e);
      }
      if (p !== null) return { profile: p, source: ProfileSourceCwd };
      return { profile: DefaultProfile, source: ProfileSourceDefault };
    }
    if (!allowDisk) throw indexUnreadable(idxErr!);
    let set: HostSet | null = null;
    try {
      set = HostSet.load('');
    } catch {
      set = null;
    }
    if (set !== null) {
      let p: string | null;
      try {
        p = matchCwd(set.diskIndex(), cwd, this.#projectHint);
      } catch (e) {
        throw this.#ambiguousCwd(e);
      }
      if (p !== null) return { profile: p, source: ProfileSourceDisk };
    }
    return { profile: DefaultProfile, source: ProfileSourceDefault };
  }
  /** Go cellProfile: the Cell this invocation's Cell-scoped requests go to (resolved once); a fail-closed answer is kept in resolveErr. */
  async cellProfile(): Promise<string> {
    if (this.#resolved === null) {
      let res: Resolution;
      try {
        res = await this.resolveProfile(false);
      } catch (err) {
        const ae = asPfError(err);
        if (ae !== null && (ae.code === ERROR_CODES.ErrDaemonGone || this.#ambiguity !== null)) {
          this.#resolveErr = err as Error;
          res = { profile: '', source: '' };
        } else {
          res = { profile: this.flagProfile, source: ProfileSourceFlag };
        }
      }
      this.#resolved = res;
    }
    return this.#resolved.profile;
  }
  /** the resolver's fail-closed answer (an unreadable index, an ambiguous cwd); null = none */
  get resolveErr(): Error | null {
    return this.#resolveErr;
  }
  /** the last ambiguous cwd resolution (null = none) */
  get ambiguity(): AmbiguousCwdError | null {
    return this.#ambiguity;
  }
  /** Go hostIndex: the station's effective workspace index (GET /profiles, 5 s bound), read once. */
  async hostIndex(): Promise<IndexEntry[]> {
    if (this.#index === null) {
      const read: IndexRead = { rows: [], err: null };
      try {
        const raw = await stationClient(this.link.engine('', { socket: this.hostSocket(), token: this.#token(), timeoutMs: INDEX_TIMEOUT_MS }))(routes.getProfiles);
        let out: cli.ProfilesResponse;
        try {
          out = decode(cli.ProfilesResponse, raw.toString('utf8'));
        } catch (e) {
          throw new WrappedError('GET /profiles: unreadable answer: ', e);
        }
        read.rows = (out?.index ?? []).map((r) => ({ profile: r.profile ?? '', workspace: r.workspace ?? '', projects: r.projects ?? [] }));
      } catch (e) {
        read.err = e as Error;
      }
      this.#index = read;
    }
    if (this.#index.err) throw this.#index.err;
    return this.#index.rows;
  }
  /** Go explicitProfile: --profile or PF_PROFILE names the Cell. */
  explicitProfile(): boolean {
    return this.flagProfile.trim() !== '' || (this.env.PF_PROFILE ?? '').trim() !== '';
  }

  async workflowsDir(): Promise<string | null> {
    const { readHostFacts } = await import('../shared/lanes.ts');
    const facts = await readHostFacts(this);
    return facts.reachable && facts.workflowsDir ? facts.workflowsDir : null;
  }

  async needsAnalysis(project: string, bundle: string): Promise<boolean> {
    const { laneOfCreate } = await import('../shared/lanes.ts');
    return (await laneOfCreate(this, project, bundle))?.requiresAcceptance() ?? true;
  }

  /** --socket > PF_DAEMON_SOCKET > the host file's daemon_socket > the default. */
  hostSocket(): string {
    if (this.flagSocket !== '') return this.flagSocket;
    const v = this.env.PF_DAEMON_SOCKET ?? '';
    if (v !== '') return v;
    try {
      const host = loadFileConfig('');
      if (host.daemonSocket !== '') return host.daemonSocket;
    } catch {
      // an unreadable Host file: the resolved config's socket
    }
    return this.cfg.daemonSocket;
  }
  #hostPath(): string {
    return this.configPath !== '' ? this.configPath : defaultConfigPath();
  }
  /** a named Cell's file, or the Host's typed DAEMON-404 refusal when no such Cell is configured */
  #cellFile(host: Config, profile: string): { plan: Plan; file: string } {
    const dir = dirname(this.#hostPath());
    if (validName(profile) !== '') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
    const path = join(dir, hubFileName(profile));
    if (!existsSync(path)) throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dir));
    const cfg = loadHubFile(host, path);
    return { plan: cfg.mapping, file: basename(path) };
  }
  /** Go routedCellMapping: the [workspace] mapping of the routed Cell (fail-closed), and its file's base name. */
  async routedCellMapping(): Promise<{ plan: Plan; file: string }> {
    if (this.step !== '' || this.task !== '') return { plan: this.cfg.mapping, file: HostFileName };
    const profile = await this.cellProfile();
    if (this.#resolveErr) throw this.#resolveErr;
    if (profile === '' || profile === DefaultProfile) return { plan: this.cfg.mapping, file: HostFileName };
    return this.#cellFile(this.cfg, profile);
  }
  /** Go routedCellPlanLocal: the routed Cell's mapping as the local verbs resolve it (disk index when no station answers). */
  async routedCellPlanLocal(): Promise<{ plan: Plan; file: string }> {
    const res = await this.resolveProfile(true);
    const hostPath = this.#hostPath();
    if (res.profile === '' || res.profile === DefaultProfile) {
      return { plan: loadFileConfig(hostPath).mapping, file: HostFileName };
    }
    if (validName(res.profile) !== '') throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(res.profile, dirname(hostPath)));
    return this.#cellFile(loadFileConfig(hostPath), res.profile);
  }
  /** Go candidateCells: the candidate profiles of an ambiguous cwd (sorted), else null. */
  async candidateCells(): Promise<string[] | null> {
    if (this.step !== '' || this.task !== '') return null;
    await this.cellProfile();
    if (this.#resolveErr === null || this.#ambiguity === null) return null;
    return this.#ambiguity.candidates.map((c) => c.profile);
  }
  /** Go forCell: a copy of the invocation routed to one Cell, the way --profile routes it. */
  forCell(profile: string): CliContext {
    const c = new CliContext({
      cfg: this.cfg, json: this.json, stdout: this.stdout, stderr: this.stderr, stdin: this.stdin, configPath: this.configPath,
      flagServer: this.flagServer, flagAPIKey: this.flagAPIKey, flagSocket: this.flagSocket, flagUser: this.flagUser,
      flagProfile: profile, env: this.env, cwd: this.cwd, now: this.now, link: this.link,
    });
    c.step = this.step;
    c.task = this.task;
    c.#projectHint = this.#projectHint;
    c.#index = this.#index;
    c.#resolved = { profile, source: ProfileSourceFlag };
    return c;
  }
  /** Go dirCandidates: the Cells mapping dir or an ancestor (station index, else disk), for the --cwd reads. */
  async dirCandidates(dir: string): Promise<CwdCandidate[] | null> {
    if (this.explicitProfile() || this.configPath !== '' || this.step !== '' || this.task !== '') return null;
    let idx: IndexEntry[];
    try {
      idx = await this.hostIndex();
    } catch {
      try {
        idx = HostSet.load('').diskIndex();
      } catch {
        return null;
      }
    }
    return candidates(idx, dir);
  }

  // ---- clients ---------------------------------------------------------------

  /** Go ctx.aihub(): the business client — through the station's /aihub proxy to the routed Cell, never a Hub. */
  async aihub(): Promise<AihubClient> {
    let profile = '';
    if (this.step === '' && this.task === '') {
      profile = await this.cellProfile();
      if (this.#resolveErr) return this.link.hub('', { socket: this.cfg.daemonSocket, token: '', refusal: this.#resolveErr });
    }
    return this.link.hub(profile, { socket: this.cfg.daemonSocket, token: this.#token() });
  }
  /**
   * Go ctx.daemon(): the station transport stamped with the routed Cell (none in a step or task); timeoutMs bounds
   * each request (default the transport's).
   */
  async engine(timeoutMs?: number): Promise<EngineTransport> {
    let profile = '';
    if (this.step === '' && this.task === '') {
      profile = await this.cellProfile();
      if (this.#resolveErr) return this.link.engine('', { socket: this.cfg.daemonSocket, token: '', refusal: this.#resolveErr });
    }
    return this.link.engine(profile, { socket: this.cfg.daemonSocket, token: this.#token(), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  }
  /**
   * The station transport for an explicit route (Go: NewDaemonClient(sock)
   * with d.Profile set by hand): profile "" sends no X-PF-Profile (a
   * Host-scope request, or the default Cell); sock defaults to the
   * config's daemon socket.
   */
  engineFor(profile: string, sock?: string): EngineTransport {
    return this.link.engine(profile, { socket: sock ?? this.cfg.daemonSocket, token: this.#token() });
  }
  /**
   * The Host face as an OpContext (the Cell registry and lifecycle ops): the Host socket (--socket, PF_DAEMON_SOCKET,
   * the Host file's daemon_socket), no Cell stamp, no Cell resolution.
   */
  hostContext(): OpContext {
    const route = { socket: this.hostSocket(), token: this.#token() };
    return { ...workCalls, hub: this.link.hub('', route), engine: this.link.engine('', route), profile: '', identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }
  /** The OpContext over aihub() and engine(): resolves the Cell (once) at this call, like Go's client constructors. */
  async opContext(): Promise<OpContext> {
    const hub = await this.aihub();
    const engine = await this.engine();
    const profile = this.step === '' && this.task === '' && this.#resolveErr === null ? (this.#resolved?.profile ?? '') : '';
    return { ...workCalls, hub, engine, profile, identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }
}
