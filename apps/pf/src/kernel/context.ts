import { basename, dirname } from 'node:path';
import { socket as routes } from '@polyforge/contract';
import { cli, decode, ERROR_CODES, projectOfRef, protocol } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import { PfError, WrappedError } from '@polyforge/kernel';
import {
  AmbiguousCwdError, candidates, configFile, defaultConfigPath, DefaultProfile, indexOf, matchCwd,
  resolveHost, unknownProfileDetail, validName, workspacePlan, type ConfigDocument, type CwdCandidate,
  type IndexEntry, type Plan,
} from '@polyforge/settings';
import { stationClient, INDEX_TIMEOUT_MS, newProxyClient, udsTransport } from '../transport/index.ts';
import type { Writer } from './flag.ts';
import type { EngineTransport, OpContext, OpIdentity } from './op.ts';
import { version } from './version.ts';
import { renderTranscript } from '../shared/transcript.ts';
import { workCalls } from '../shared/work.ts';
import { isButler, stationToken } from './stepctx.ts';

export interface Reader {
  readAll(): Buffer;
  fd?: number;
}

export interface StationRoute {
  socket: string;
  token: string;
  /** A failed resolution must reject before sending anything. */
  refusal?: Error | null;
  timeoutMs?: number;
}

/** Station callers dispatch in process; CLI callers use the same operations over the socket. */
export interface StationLink {
  engine(profile: string, route: StationRoute): EngineTransport;
  hub(profile: string, route: StationRoute): AihubClient;
}

export const socketLink: StationLink = {
  engine: (profile, r) => udsTransport({ socket: r.socket, profile, token: r.token, refusal: r.refusal, timeoutMs: r.timeoutMs }),
  hub: (profile, r) => newProxyClient(r.socket, profile, { token: r.token, refusal: r.refusal }),
};

export interface CliInit {
  config?: ConfigDocument;
  json: boolean;
  stdout: Writer;
  stderr: Writer;
  stdin: Reader;
  configPath: string;
  flagSocket?: string;
  flagUser?: string;
  flagProfile: string;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
  link?: StationLink;
}

export function indexUnreadable(cause: Error): PfError {
  return new PfError(ERROR_CODES.ErrDaemonGone, `the Host's effective workspace index could not be read (GET /profiles: ${cause.message}), so this command's Cell is unknown and nothing was sent — start or repair the station (the host's service manager runs it) and retry, or name the Cell with --profile; pf doctor works without it`);
}

/**
 * The butler preview's source over the step's context (null = none): the
 * snapshot, and a step's chat rendered as the transcript page. The watch
 * ops are the execution package's, loaded only when the preview asks for
 * them — the kernel itself stays light on the step's hot path.
 */
export function previewSource(ctx: OpContext | null) {
  if (!ctx) return null;
  return {
    station: ctx.station.bind(ctx),
    async snapshot(wi: string) {
      return (await import('@polyforge/execution')).watchOnce(ctx, { wi, after: 0 });
    },
    async chat(wi: string, step: string) {
      const { watchTranscript } = await import('@polyforge/execution');
      const raw = await watchTranscript(ctx, { wi, step, limit: 200 });
      const answer = decode(protocol.TranscriptAnswer, raw.toString('utf8')) ?? ({} as protocol.TranscriptAnswer);
      return renderTranscript(wi, answer);
    },
  };
}

export class CliContext {
  readonly version = version;
  readonly previewSource = previewSource;
  readonly json: boolean;
  readonly stdout: Writer;
  readonly stderr: Writer;
  readonly stdin: Reader;
  readonly configPath: string;
  readonly flagProfile: string;
  readonly env: CliInit['env'];
  readonly cwd: string;
  readonly now: () => Date;
  readonly link: StationLink;
  step = '';
  task = '';
  readonly #init: CliInit;
  #config?: ConfigDocument;
  #host?: ReturnType<typeof resolveHost>;
  #profile?: string;
  #resolveErr: Error | null = null;
  #projectHint = '';
  #ambiguity: AmbiguousCwdError | null = null;
  #index?: Promise<IndexEntry[]>;

  constructor(init: CliInit) {
    this.#init = init;
    this.#config = init.config;
    this.json = init.json;
    this.stdout = init.stdout;
    this.stderr = init.stderr;
    this.stdin = init.stdin;
    this.configPath = init.configPath || defaultConfigPath(init.env);
    this.flagProfile = init.flagProfile;
    this.env = init.env;
    this.cwd = init.cwd;
    this.now = init.now ?? (() => new Date());
    this.link = init.link ?? socketLink;
  }

  // Doctor reports bad configuration itself; local lane validation need not read it at all.
  get config(): ConfigDocument {
    // The station must report project policy failures on the affected operation, not every CLI call.
    return this.#config ??= configFile(this.configPath).routing();
  }

  get host() {
    return this.#host ??= resolveHost(this.config.host, this.env);
  }

  hostSocket(): string {
    return this.#init.flagSocket || this.env.PF_DAEMON_SOCKET || this.host.socket;
  }

  identity(): OpIdentity {
    const profile = this.#profile ?? (this.explicitProfile() || DefaultProfile);
    const user = this.#init.flagUser || this.env.PF_USER_ID || this.config.hub[profile]?.user_id || '';
    return { user, step: this.step, task: this.task };
  }

  bindProject(project: string): void {
    this.#projectHint ||= project.trim();
  }

  bindRef(ref: string): void {
    this.bindProject(projectOfRef(ref));
  }

  explicitProfile(): string {
    return this.flagProfile.trim() || this.env.PF_PROFILE?.trim() || '';
  }

  #diskIndex(): IndexEntry[] {
    const doc = this.config;
    return Object.keys(doc.hub).flatMap(name => indexOf(name, workspacePlan(doc, name)));
  }

  async #resolve(local: boolean): Promise<string> {
    const profile = this.explicitProfile();
    if (profile) {
      const bad = validName(profile);
      if (bad) throw new Error(bad);
      return profile;
    }
    let rows: IndexEntry[];
    try {
      rows = await this.hostIndex();
    } catch (err) {
      if (!local) throw indexUnreadable(err as Error);
      rows = this.#diskIndex();
    }
    try {
      return matchCwd(rows, this.cwd, this.#projectHint) ?? DefaultProfile;
    } catch (err) {
      if (err instanceof AmbiguousCwdError) this.#ambiguity = err;
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
    }
  }

  async cellProfile(): Promise<string> {
    if (this.#profile === undefined) {
      try {
        this.#profile = await this.#resolve(false);
      } catch (err) {
        this.#resolveErr = err as Error;
        this.#profile = '';
      }
    }
    return this.#profile;
  }

  hostIndex(): Promise<IndexEntry[]> {
    return this.#index ??= this.#readIndex();
  }

  async #readIndex(): Promise<IndexEntry[]> {
    const engine = this.link.engine('', { ...this.#route(), timeoutMs: INDEX_TIMEOUT_MS });
    const raw = await stationClient(engine)(routes.getProfiles);
    try {
      const out = decode(cli.ProfilesResponse, raw.toString('utf8'));
      return (out?.index ?? []).map(r => ({ profile: r.profile ?? '', workspace: r.workspace ?? '', projects: r.projects ?? [] }));
    } catch (err) {
      throw new WrappedError('GET /profiles: unreadable answer: ', err);
    }
  }

  async workflowsDir(): Promise<string | null> {
    const { readHostFacts } = await import('../shared/lanes.ts');
    const facts = await readHostFacts(this);
    return facts.reachable && facts.workflowsDir ? facts.workflowsDir : null;
  }

  async needsAnalysis(project: string, bundle: string): Promise<boolean> {
    const { laneOfCreate } = await import('../shared/lanes.ts');
    return (await laneOfCreate(this, project, bundle))?.acceptance !== 'none';
  }

  #mapping(profile: string): { plan: Plan; file: string } {
    const doc = this.config;
    if (profile !== DefaultProfile && !Object.hasOwn(doc.hub, profile)) {
      throw new PfError(ERROR_CODES.ErrDaemonNotFound, unknownProfileDetail(profile, dirname(this.configPath)));
    }
    return { plan: workspacePlan(doc, profile), file: basename(this.configPath) };
  }

  async routedCellMapping(): Promise<{ plan: Plan; file: string }> {
    if (this.step || this.task) return this.#mapping(DefaultProfile);
    const profile = await this.cellProfile();
    if (this.#resolveErr) throw this.#resolveErr;
    return this.#mapping(profile);
  }

  async routedCellPlanLocal(): Promise<{ plan: Plan; file: string }> {
    return this.#mapping(await this.#resolve(true));
  }

  async candidateCells(): Promise<string[] | null> {
    if (this.step || this.task) return null;
    await this.cellProfile();
    return this.#ambiguity?.candidates.map(c => c.profile) ?? null;
  }

  forCell(profile: string): CliContext {
    const copy = new CliContext({ ...this.#init, config: this.config, json: this.json, flagProfile: profile });
    copy.step = this.step;
    copy.task = this.task;
    copy.#projectHint = this.#projectHint;
    copy.#index = this.#index;
    copy.#profile = profile;
    return copy;
  }

  async dirCandidates(dir: string): Promise<CwdCandidate[] | null> {
    if (this.explicitProfile() || this.step || this.task) return null;
    const rows = await this.hostIndex().catch(() => this.#diskIndex());
    return candidates(rows, dir);
  }

  #route(): StationRoute {
    return { socket: this.hostSocket(), token: stationToken(this.env) };
  }

  // The station identifies dispatched actors by their token, not by a caller-selected header.
  async #wireProfile(): Promise<string> {
    if (this.step || this.task) return '';
    const profile = await this.cellProfile();
    return isButler(this.env) ? '' : profile;
  }

  async aihub(): Promise<AihubClient> {
    const profile = await this.#wireProfile();
    return this.link.hub(profile, { ...this.#route(), refusal: this.#resolveErr });
  }

  async engine(timeoutMs?: number): Promise<EngineTransport> {
    const profile = await this.#wireProfile();
    return this.link.engine(profile, { ...this.#route(), refusal: this.#resolveErr, timeoutMs });
  }

  engineFor(profile: string, socket = this.hostSocket()): EngineTransport {
    return this.link.engine(isButler(this.env) ? '' : profile, { socket, token: stationToken(this.env) });
  }

  hostContext(): OpContext {
    const route = this.#route();
    return { ...workCalls, hub: this.link.hub('', route), engine: this.link.engine('', route), profile: '', identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }

  async opContext(): Promise<OpContext> {
    const hub = await this.aihub();
    const engine = await this.engine();
    const profile = this.step || this.task ? '' : this.#profile ?? '';
    return { ...workCalls, hub, engine, profile, identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }
}
