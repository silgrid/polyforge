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

import type { AihubClient } from '@polyforge/pf-core/aihub';
import type { AmbiguousCwdError, Config, CwdCandidate, IndexEntry, Plan } from '@polyforge/pf-core/config';
import type { Writer } from './flag.ts';
import type { EngineTransport, OpContext, OpIdentity } from './op.ts';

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
}

/** One invocation (Go: cli.Context). */
export class CliContext {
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
  }

  /** The caller (identity of the OpContext). */
  identity(): OpIdentity {
    throw new Error('unimplemented: CliContext.identity');
  }

  // ---- the Cell resolver (Go: profile.go) ----------------------------------

  /** Go bindProject: the project the invocation names, the resolver's cwd hint; the first bound wins, "" binds nothing. */
  bindProject(project: string): void {
    throw new Error('unimplemented: CliContext.bindProject');
  }
  /** Go bindRef: binds the project of a <project>#<seq> or <project>-<seq> reference (a wi_ id binds nothing). */
  bindRef(ref: string): void {
    throw new Error('unimplemented: CliContext.bindRef');
  }
  /** Go resolveProfile: allowDisk lets a local verb match the cwd against the files on disk when no station answers. */
  async resolveProfile(allowDisk: boolean): Promise<Resolution> {
    throw new Error('unimplemented: CliContext.resolveProfile');
  }
  /** Go cellProfile: the Cell this invocation's Cell-scoped requests go to (resolved once); a fail-closed answer is kept in resolveErr. */
  async cellProfile(): Promise<string> {
    throw new Error('unimplemented: CliContext.cellProfile');
  }
  /** the resolver's fail-closed answer (an unreadable index, an ambiguous cwd); null = none */
  get resolveErr(): Error | null {
    throw new Error('unimplemented: CliContext.resolveErr');
  }
  /** the last ambiguous cwd resolution (null = none) */
  get ambiguity(): AmbiguousCwdError | null {
    throw new Error('unimplemented: CliContext.ambiguity');
  }
  /** Go hostIndex: the station's effective workspace index (GET /profiles, 5 s bound), read once. */
  async hostIndex(): Promise<IndexEntry[]> {
    throw new Error('unimplemented: CliContext.hostIndex');
  }
  /** Go explicitProfile: --profile or PF_PROFILE names the Cell. */
  explicitProfile(): boolean {
    throw new Error('unimplemented: CliContext.explicitProfile');
  }
  /** Go hostSocket: --socket > PF_DAEMON_SOCKET > the Host file's daemon_socket > the default. */
  hostSocket(): string {
    throw new Error('unimplemented: CliContext.hostSocket');
  }
  /** Go routedCellMapping: the [workspace] mapping of the routed Cell (fail-closed), and its file's base name. */
  async routedCellMapping(): Promise<{ plan: Plan; file: string }> {
    throw new Error('unimplemented: CliContext.routedCellMapping');
  }
  /** Go routedCellPlanLocal: the routed Cell's mapping as the local verbs resolve it (disk index when no station answers). */
  async routedCellPlanLocal(): Promise<{ plan: Plan; file: string }> {
    throw new Error('unimplemented: CliContext.routedCellPlanLocal');
  }
  /** Go candidateCells: the candidate profiles of an ambiguous cwd (sorted), else null. */
  async candidateCells(): Promise<string[] | null> {
    throw new Error('unimplemented: CliContext.candidateCells');
  }
  /** Go forCell: a copy of the invocation routed to one Cell, the way --profile routes it. */
  forCell(profile: string): CliContext {
    throw new Error('unimplemented: CliContext.forCell');
  }
  /** Go dirCandidates: the Cells mapping dir or an ancestor (station index, else disk), for the --cwd reads. */
  async dirCandidates(dir: string): Promise<CwdCandidate[] | null> {
    throw new Error('unimplemented: CliContext.dirCandidates');
  }

  // ---- clients ---------------------------------------------------------------

  /** Go ctx.aihub(): the business client — through the station's /aihub proxy to the routed Cell, never a Hub. */
  async aihub(): Promise<AihubClient> {
    throw new Error('unimplemented: CliContext.aihub');
  }
  /** Go ctx.daemon(): the station transport stamped with the routed Cell (none in a step or task). */
  async engine(): Promise<EngineTransport> {
    throw new Error('unimplemented: CliContext.engine');
  }
  /**
   * The station transport for an explicit route (Go: NewDaemonClient(sock)
   * with d.Profile set by hand): profile "" sends no X-PF-Profile (a
   * Host-scope request, or the default Cell); sock defaults to the
   * config's daemon socket.
   */
  engineFor(profile: string, sock?: string): EngineTransport {
    throw new Error('unimplemented: CliContext.engineFor');
  }
  /** The OpContext over aihub() and engine(): resolves the Cell (once) at this call, like Go's client constructors. */
  async opContext(): Promise<OpContext> {
    throw new Error('unimplemented: CliContext.opContext');
  }
}
