// 「升级…」 of a shared AIHub (polyforge#302): a job of the Mac main process, one per AIHub address. Over SSH with the
// app key to the target saved for that address, it reads the channel's signed aihub pointer for the server's arch,
// then runs deploy.sh on the server (shared/aihub-upgrade.ts: downloaded and checked there, started detached). A drill
// (deploy.sh --dry-run, read only on the server) comes first; the upgrade is taken only for the version and container
// this app drilled last for that AIHub, deleting exactly the old backups that drill named. The job follows the run's
// log by short queries, so a dropped connection logs in again and goes on; the run never depends on this process
// (quitting the app or closing Settings leaves it going, and 「检查」 finds it again). Its outcome stays until dismissed,
// in memory only.
// Reach: only the Mac app's own pages, through the preload bridge (RemoteInstall); a step agent runs inside a host's
// container and has no way to this process.
import {
  aihubAddress, aihubArch, aihubCheckScript, aihubFollowScript, aihubInputIssue, aihubStartScript, deployLine, deployPrevious,
  deployReason, parseAihubCheck, parseAihubFollow, planPrune,
} from '../shared/aihub-upgrade.ts';
import type {
  AihubArch, AihubCheck, AihubOutcome, AihubPlan, AihubRunKind, AihubSource, AihubUpgradeInput, AihubUpgradeJob,
} from '../shared/aihub-upgrade.ts';
import { AIHUB_UPGRADE_COPY } from '../shared/aihub-upgrade-copy.ts';
import type { SshFailureCode } from '@polyforge/ui/kit/browser';
import type { SshFailure, SshResult, SshTarget } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { SshConnection } from './ssh-session.ts';

const copy = AIHUB_UPGRADE_COPY.fail;
const maxLines = 200;
/** A check or log query on the server: a hung dockerd ends as a timeout. */
const queryWait = 60_000;
/** The start script downloads the image archive (about 60 MB) before it starts deploy.sh. */
const startWait = 20 * 60_000;
/** Between two reads of the run's log. */
const pollEvery = 2000;
/** How long the job keeps logging in again after the connection dropped, before it stops following. */
const reconnectFor = 5 * 60_000;

export type AihubLogin = (target: SshTarget) => Promise<{ ok: true; connection: SshConnection } | SshFailure>;

export type AihubUpgraderDeps = {
  /** The SSH target saved for the AIHub address (SshStore.aihubTargets). */
  target(aihub: string): Promise<SshTarget | undefined>;
  /** A login with the app key; the server's key must be the remembered one (RemoteInstaller). */
  login: AihubLogin;
  /** The channel's newest for the arch (aihub-source.ts); null for none, throws when unreadable. */
  source(arch: AihubArch): Promise<AihubSource | null>;
  /** A job changed (null: dismissed). */
  notify(aihub: string, job: AihubUpgradeJob | null): void;
  now?: () => number;
  /** The run's UTC stamp, YYYYMMDDTHHMMSSZ. */
  stamp?: () => string;
  pollEvery?: number;
  reconnectFor?: number;
  /** Every query's wait, the start script's included (tests). */
  queryWait?: number;
  /** The server's work directory (tests). */
  work?: string;
};

const failure = (code: SshFailureCode, message?: string, extra: Partial<SshFailure> = {}): SshFailure =>
  ({ ok: false, code, message: message ?? WORKSTATION_COPY.ssh.fail[code], ...extra });
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref?.());
const snapshot = (job: AihubUpgradeJob): AihubUpgradeJob => ({ ...job, lines: [...job.lines], plan: job.plan.map(entry => ({ ...entry })) });
const utcStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** The run a job follows: the one it started, or the one 「检查」 found on the server (`follow`). */
type Following = { kind: AihubRunKind; version: string; log: string };
/** start's input: a new run, or `follow` the run the server has (after the app restarted). */
type StartInput = AihubUpgradeInput & { follow?: boolean };

export class AihubUpgrader {
  private readonly jobs = new Map<string, AihubUpgradeJob>();
  /** The last successful drill per AIHub: its version, container and the old backups its plan named. */
  private readonly drilled = new Map<string, { version: string; container?: string; prune: string[] }>();
  private readonly deps: AihubUpgraderDeps;

  constructor(deps: AihubUpgraderDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  job(aihub: unknown): AihubUpgradeJob | null {
    const key = aihubAddress(aihub);
    const job = key ? this.jobs.get(key) : undefined;
    return job ? snapshot(job) : null;
  }

  /** Drops a finished job's outcome; a running job stays. */
  dismiss(aihub: unknown): boolean {
    const key = aihubAddress(aihub);
    const job = key ? this.jobs.get(key) : undefined;
    if (!key || !job?.result) return false;
    this.jobs.delete(key);
    this.deps.notify(key, null);
    return true;
  }

  private async withLogin<T extends object>(key: string, task: (connection: SshConnection) => Promise<T | SshFailure>): Promise<T | SshFailure> {
    const target = await this.deps.target(key);
    if (!target) return failure('not-found', copy.noTarget);
    const login = await this.deps.login(target);
    if (!login.ok) return login;
    try { return await task(login.connection); } finally { login.connection.end(); }
  }

  private async query(connection: SshConnection, script: string, wait = this.deps.queryWait ?? queryWait) {
    const result = await connection.run(script, wait);
    if (result.timedOut) return failure('timeout', WORKSTATION_COPY.ssh.commandTimeout);
    if (result.lost) return failure('disconnected');
    return result;
  }

  /** The server's facts (root, arch, AIHub containers, its run) and the channel's newest for its arch. */
  private async facts(connection: SshConnection): Promise<(AihubCheck & { source: AihubSource | null }) | SshFailure> {
    const result = await this.query(connection, aihubCheckScript(this.deps.work));
    if ('ok' in result) return result;
    const report = parseAihubCheck(result.stdout, this.deps.work);
    if (report.uid !== '0') return failure('not-root', copy.notRoot);
    if (!report.docker) return failure('remote-failed', copy.noDocker);
    const arch = aihubArch(report.machine);
    let source: AihubSource | null = null;
    if (arch) {
      try { source = await this.deps.source(arch); } catch { return failure('remote-failed', copy.channel); }
    }
    return {
      ...(arch && { arch }), containers: report.containers, ...(report.run && { run: report.run }),
      ...(source && { latest: { version: source.version } }), source,
    };
  }

  /** 「检查」: read only, nothing starts. */
  async check(aihub: unknown): Promise<SshResult<AihubCheck>> {
    const key = aihubAddress(aihub);
    if (!key) return failure('invalid');
    try {
      return await this.withLogin(key, async connection => {
        const facts = await this.facts(connection);
        if ('ok' in facts) return facts;
        const { source: _source, ...check } = facts;
        return { ok: true as const, ...check };
      });
    } catch (error) {
      console.error('AIHub check failed:', (error as Error).message);
      return failure('remote-failed');
    }
  }

  /**
   * Starts a drill or the upgrade of the AIHub at `aihub`, or attaches to its running job (`attached`). Refused at once:
   * a bad input, an AIHub without a saved SSH target, an upgrade this app did not drill (that version and container,
   * those backups to delete). With `follow`, nothing new starts: the job follows the run 「检查」 found on the server.
   * Everything after (login, channel, download, deploy.sh) is the job's and ends in its outcome.
   */
  async start(aihub: unknown, input: unknown): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>> {
    const key = aihubAddress(aihub);
    if (!key) return failure('invalid');
    const current = this.jobs.get(key);
    if (current && !current.result) return { ok: true, job: snapshot(current), attached: true };
    const follow = (input as { follow?: unknown } | null)?.follow;
    if (aihubInputIssue(input) || (follow !== undefined && follow !== true)) return failure('invalid');
    const wanted = input as StartInput;
    if (!(await this.deps.target(key))) return failure('not-found', copy.noTarget);
    if (!wanted.follow && wanted.kind === 'upgrade') {
      const drill = this.drilled.get(key);
      if (!drill || drill.version !== wanted.version || drill.container !== wanted.container) return failure('invalid', copy.drillFirst);
      if ([...(wanted.confirmPrune ?? [])].sort().join() !== drill.prune.join()) return failure('invalid', copy.pruneMismatch);
    }
    // Checked again after the await: a second start meanwhile attaches to the first one's job.
    const other = this.jobs.get(key);
    if (other && !other.result) return { ok: true, job: snapshot(other), attached: true };
    const job: AihubUpgradeJob = { aihub: key, kind: wanted.kind, version: wanted.version, phase: 'connect', lines: [], plan: [], started: this.now() };
    this.jobs.set(key, job);
    const changed = () => { if (this.jobs.get(key) === job) this.deps.notify(key, snapshot(job)); };
    changed();
    const finish = (result: SshResult<AihubOutcome>) => {
      job.result = result;
      job.finished = this.now();
      if (result.ok && result.kind === 'drill') {
        this.drilled.set(key, { version: result.version, ...(wanted.container && { container: wanted.container }), prune: planPrune(result.plan) });
      }
      if (result.ok && result.kind === 'upgrade') this.drilled.delete(key);
      changed();
    };
    void this.run(key, job, wanted, changed).then(finish, (error: Error) => {
      console.error('AIHub upgrade failed:', error?.message);
      finish(failure('remote-failed'));
    });
    return { ok: true, job: snapshot(job), attached: false };
  }

  /** The job's work: start the run (or find the one to follow), then follow its log to its end. */
  private async run(key: string, job: AihubUpgradeJob, input: StartInput, changed: () => void): Promise<SshResult<AihubOutcome>> {
    const started = await this.withLogin<{ following: Following }>(key, async connection => {
      const facts = await this.facts(connection);
      if ('ok' in facts) return facts;
      if (input.follow) {
        const run = facts.run;
        if (!run || run.kind !== input.kind || run.version !== input.version) return failure('not-found', copy.noRun);
        return { following: run };
      }
      if (facts.run?.state === 'running') return failure('busy', copy.running);
      if (!facts.containers.length) return failure('remote-failed', copy.noAihub);
      if (input.container ? !facts.containers.some(item => item.name === input.container) : facts.containers.length > 1) {
        return failure('invalid', copy.pickContainer);
      }
      if (!facts.arch) return failure('remote-failed', copy.arch);
      if (!facts.source) return failure('remote-failed', copy.noRelease);
      if (facts.source.version !== input.version) return failure('invalid', copy.versionChanged);
      job.phase = 'download';
      changed();
      const script = aihubStartScript(facts.source, input, (this.deps.stamp ?? utcStamp)(), this.deps.work);
      const result = await this.query(connection, script, this.deps.queryWait ?? startWait);
      if ('ok' in result) return result;
      const said = new Map<string, string>();
      for (const line of result.stdout) {
        const [marker, name, value] = line.split('\t');
        if (marker === '@pf' && (name === 'log' || name === 'error')) said.set(name, value ?? '');
      }
      const error = said.get('error');
      if (error === 'not-root') return failure('not-root', copy.notRoot);
      if (error === 'busy') return failure('busy', copy.running);
      if (error === 'download') return failure('install-failed', copy.download(new URL(facts.source.archive.url).host));
      if (error === 'sha') return failure('install-failed', copy.sha);
      const log = said.get('log');
      if (error !== undefined || !log) return failure('install-failed', copy.package);
      return { following: { kind: input.kind, version: input.version, log } };
    });
    if ('ok' in started) return started;
    return this.follow(key, job, started.following, changed);
  }

  /**
   * Reads the run's log until its `@exit` line. A dropped connection logs in again for up to reconnectFor; a process
   * gone without its exit line (killed, the server rebooted) is a lost run, once a second read finds nothing more.
   */
  private async follow(key: string, job: AihubUpgradeJob, run: Following, changed: () => void): Promise<SshResult<AihubOutcome>> {
    const all: string[] = [];
    let exit: number | undefined;
    let connection: SshConnection | undefined;
    let lostSince: number | undefined;
    let dead = 0;
    const wait = () => delay(this.deps.pollEvery ?? pollEvery);
    try {
      while (exit === undefined) {
        if (lostSince !== undefined && this.now() - lostSince > (this.deps.reconnectFor ?? reconnectFor)) {
          return failure('disconnected', copy.followLost(run.log));
        }
        if (!connection) {
          const target = await this.deps.target(key);
          const login = target ? await this.deps.login(target) : failure('not-found', copy.noTarget);
          if (!login.ok) {
            lostSince ??= this.now();
            await wait();
            continue;
          }
          connection = login.connection;
        }
        const result = await connection.run(aihubFollowScript(run.log, all.length, this.deps.work), this.deps.queryWait ?? queryWait);
        if (result.lost || result.timedOut) {
          connection.end();
          connection = undefined;
          lostSince ??= this.now();
          await wait();
          continue;
        }
        lostSince = undefined;
        const report = parseAihubFollow(result.stdout);
        if (report.gone) return failure('install-failed', copy.logGone(run.log));
        let touched = false;
        for (const line of report.lines) {
          all.push(line);
          const said = deployLine(line);
          if (said && 'exit' in said) exit = said.exit;
          else if (said && 'phase' in said) { job.phase = said.phase; touched = true; }
          else if (said && 'plan' in said) { job.plan = [...job.plan, said.plan]; touched = true; }
          if (!line.startsWith('@')) { job.lines = [...job.lines, line].slice(-maxLines); touched = true; }
        }
        if (touched) changed();
        if (exit !== undefined) break;
        dead = !report.alive && !report.lines.length ? dead + 1 : 0;
        if (dead >= 2) return failure('install-failed', copy.lost(run.log));
        await wait();
      }
    } finally { connection?.end(); }
    return this.outcome(run, exit, all, job.plan);
  }

  private outcome(run: Following, exit: number, lines: string[], plan: AihubPlan): SshResult<AihubOutcome> {
    const detail = lines.filter(line => line.trim() && !line.startsWith('@')).slice(-20).join('\n');
    const previous = deployPrevious(lines);
    if (exit === 0) return { ok: true, kind: run.kind, version: run.version, plan, ...(previous && { previous }) };
    if (exit === 10) return failure('rolled-back', copy.rolledBack, { detail });
    if (exit === 11) return failure('install-failed', copy.unknown(run.log), { detail });
    if (exit === 3) return failure('busy', copy.locked, { detail });
    return failure('install-failed', copy.refused(deployReason(lines)), { detail });
  }
}
