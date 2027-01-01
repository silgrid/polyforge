import { basename, dirname } from 'node:path';
import { isRunID, socket as routes } from '@polyforge/contract';
import { cli, decode, ERROR_CODES, projectOfRef, protocol } from '@polyforge/contract/host';
import type { api, EngineTransport, WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import type { LaneRoots } from '@polyforge/workflow/host';
import { PfError, WrappedError } from '@polyforge/kernel';
import {
  AmbiguousCwdError, candidates, configFile, defaultConfigPath, DefaultProfile, matchCwd,
  resolveHost, unknownProfileDetail, validName, workspacePlan, type ConfigDocument,
  type IndexEntry, type Plan,
} from '@polyforge/settings';
import { INDEX_TIMEOUT_MS, stationClient, type StationLink, type StationRoute } from './engine-call.ts';
import { isButler, stationToken } from './actor.ts';
import type { OpContext, OpIdentity } from './op.ts';
import { renderTranscript } from './transcript.ts';

export interface CallInit {
  config?: ConfigDocument;
  configPath: string;
  flagSocket?: string;
  flagUser?: string;
  flagProfile: string;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now?: () => Date;
  notice?: (line: string) => void;
  link: StationLink;
  version: string;
  work: Pick<WorkContext<AihubClient>, 'versionCheck' | 'cutoff'>;
}

export function indexUnreadable(cause: Error): PfError {
  return new PfError(ERROR_CODES.ErrDaemonGone, `the Host's effective workspace index could not be read (GET /profiles: ${cause.message}), so this command's Cell is unknown and nothing was sent — start or repair the station (open the Polyforge app and connect to this host) and retry, or name the Cell with --profile; pf doctor works without it`);
}

export function previewSource(ctx: OpContext | null) {
  if (!ctx) return null;
  return {
    station: ctx.station.bind(ctx),
    async snapshot(wi: string) {
      return (await import('./watch/index.ts')).watchOnce(ctx, { wi, after: 0 });
    },
    async chat(wi: string, step: string) {
      const { watchTranscript } = await import('./watch/index.ts');
      const raw = await watchTranscript(ctx, { wi, step, limit: 200 });
      const answer = decode(protocol.TranscriptAnswer, raw.toString('utf8')) ?? ({} as protocol.TranscriptAnswer);
      return renderTranscript(wi, answer);
    },
  };
}

const stationCarrier = {
  station(this: { engine: EngineTransport }, ...args: Parameters<WorkContext<AihubClient>['station']>) {
    return stationClient(this.engine)(...args);
  },
} satisfies Pick<WorkContext<AihubClient>, 'station'>;

export function contextWork(work: Pick<WorkContext<AihubClient>, 'versionCheck' | 'cutoff'>) {
  return { ...stationCarrier, ...work };
}

export class CallContext<Init extends CallInit = CallInit> {
  readonly version: string;
  readonly previewSource = previewSource;
  readonly configPath: string;
  readonly flagProfile: string;
  readonly env: Init['env'];
  readonly cwd: string;
  readonly now: () => Date;
  readonly link: StationLink;
  step = '';
  task = '';
  readonly #init: Init;
  #config?: ConfigDocument;
  #host?: ReturnType<typeof resolveHost>;
  #profile?: string;
  #resolveErr: Error | null = null;
  #projectHint = '';
  #ofRun: boolean;
  #ambiguity: AmbiguousCwdError | null = null;
  #index?: Promise<IndexEntry[]>;

  constructor(init: Init) {
    this.#init = init;
    this.#config = init.config;
    this.version = init.version;
    this.configPath = init.configPath || defaultConfigPath(init.env);
    this.flagProfile = init.flagProfile;
    this.env = init.env;
    this.cwd = init.cwd;
    this.now = init.now ?? (() => new Date());
    this.link = init.link;
    this.#ofRun = isRunID(init.env.PF_BUTLER_WI);
  }

  get config(): ConfigDocument {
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
    this.#ofRun ||= isRunID(ref);
    this.bindProject(projectOfRef(ref));
  }

  explicitProfile(): string {
    return this.flagProfile.trim() || this.env.PF_PROFILE?.trim() || '';
  }

  async #resolve(): Promise<string> {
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
      throw indexUnreadable(err as Error);
    }
    try {
      const project = this.#projectHint;
      const bound = Object.values(this.config.workspace).flatMap(({ name, project: map }) => map?.[project] ? [{ name, hub: map[project].hub }] : []);
      const found = matchCwd(rows, this.cwd, project, bound.map(row => row.hub)) ?? DefaultProfile;
      const near = candidates(rows, this.cwd).map(row => row.profile), at = bound.find(row => row.hub === found);
      if (at && !(near.length ? near : [DefaultProfile]).includes(found)) this.#init.notice?.(`项目 ${project} 在 AIHub ${found}（工作空间 ${at.name}）\n`);
      return found;
    } catch (err) {
      if (err instanceof AmbiguousCwdError) this.#ambiguity = err;
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
    }
  }

  async cellProfile(): Promise<string> {
    if (this.#profile === undefined) {
      try {
        this.#profile = await this.#resolve();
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

  async laneRoots(): Promise<LaneRoots | null> {
    const { readHostFacts } = await import('./host-facts.ts');
    return (await readHostFacts(this)).laneRoots;
  }

  async requiresAcceptance(_project: string, bundle: string, pin: api.LanePin | null): Promise<boolean> {
    const { TICKET_LANE_FIELDS } = await import('@polyforge/contract');
    const { laneOf } = await import('@polyforge/workflow/host');
    const { requiresAcceptance } = await import('@polyforge/workitem');
    const { laneRegistry } = await import('./lane-registry.ts');
    const { lanePin } = await import('./station/laneclaim.ts');
    let bound;
    try {
      bound = lanePin(pin);
    } catch {
      return true;
    }
    const source = { laneRoots: () => this.laneRoots(), registry: async () => laneRegistry(await this.aihub()) };
    return requiresAcceptance(await laneOf(source, bundle, bound, TICKET_LANE_FIELDS));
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

  async candidateCells(): Promise<string[] | null> {
    if (this.step || this.task) return null;
    await this.cellProfile();
    return this.#ambiguity?.candidates.map(c => c.profile) ?? null;
  }

  forCell(profile: string): this {
    const copy = new (this.constructor as new (init: Init) => this)({ ...this.#init, config: this.config, flagProfile: profile });
    copy.step = this.step;
    copy.task = this.task;
    copy.#projectHint = this.#projectHint;
    copy.#index = this.#index;
    copy.#profile = profile;
    return copy;
  }

  #route(): StationRoute {
    return { socket: this.hostSocket(), token: stationToken(this.env) };
  }

  async #wireProfile(): Promise<string> {
    if (this.step || this.task || this.#ofRun) return '';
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
    return { ...stationCarrier, ...this.#init.work, hub: this.link.hub('', route), engine: this.link.engine('', route), profile: '', identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }

  async opContext(): Promise<OpContext> {
    const hub = await this.aihub();
    const engine = await this.engine();
    const profile = this.step || this.task ? '' : this.#profile ?? '';
    return { ...stationCarrier, ...this.#init.work, hub, engine, profile, identity: this.identity(), env: this.env, cwd: this.cwd, now: this.now };
  }
}
