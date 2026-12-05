// The image upgrade jobs of the Mac main process (IMGUPD2, dev.27): one per host. A job belongs to the app, not to the
// page that started it, so closing Settings or reloading the window leaves it running; a page shows it again from
// get() and the change notices. A start while the host's job runs attaches to it. The outcome stays until dismissed;
// quitting the app loses it (memory only: the installer's own log on the server keeps the record), so a quit while one
// runs asks first (imageUpgradeQuitGate).
import type { ImageUpgradeJob, ImageUpgradePhase, SshResult, WorkstationId } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

/** How many stdout lines a job keeps (as the run's own tail). */
const maxLines = 200;

/** What a job's launch reports while it runs; ignored once the job has ended or been replaced. */
export type ImageJobSink = {
  version(version: string): void;
  phase(phase: ImageUpgradePhase): void;
  lines(lines: string[]): void;
  /** The installer moved the HTTP host to HTTPS: where to, and why the app could not follow (ImageUpgradeJob.moved). */
  moved(moved: NonNullable<ImageUpgradeJob['moved']>): void;
};
/** The upgrade itself: resolves with its outcome (a refusal before the run included). */
export type ImageJobLaunch = (sink: ImageJobSink) => Promise<SshResult<{ version: string }>>;

const copy = (job: ImageUpgradeJob): ImageUpgradeJob => ({ ...job, lines: [...job.lines] });

export class ImageUpgradeJobs {
  private readonly jobs = new Map<WorkstationId, ImageUpgradeJob>();
  private readonly notify: (host: WorkstationId, job: ImageUpgradeJob | null) => void;
  private readonly now: () => number;

  constructor(notify: (host: WorkstationId, job: ImageUpgradeJob | null) => void, now: () => number = Date.now) {
    this.notify = notify;
    this.now = now;
  }

  get running(): boolean {
    return [...this.jobs.values()].some(job => !job.result);
  }

  get(host: WorkstationId): ImageUpgradeJob | null {
    const job = this.jobs.get(host);
    return job ? copy(job) : null;
  }

  /**
   * The host's job: the running one (`attached`), else a new one launched now, replacing an ended one. Registered before
   * `launch` runs, so a second start in the same tick attaches too.
   */
  start(host: WorkstationId, launch: ImageJobLaunch): { job: ImageUpgradeJob; attached: boolean } {
    const current = this.jobs.get(host);
    if (current && !current.result) return { job: copy(current), attached: true };
    const job: ImageUpgradeJob = { host, phase: 'connect', lines: [], started: this.now() };
    this.jobs.set(host, job);
    const mine = () => this.jobs.get(host) === job && !job.result;
    const changed = () => this.notify(host, copy(job));
    const sink: ImageJobSink = {
      version: version => { if (mine()) { job.version = version; changed(); } },
      phase: phase => { if (mine()) { job.phase = phase; changed(); } },
      lines: lines => {
        if (!mine() || !lines.length) return;
        job.lines = [...job.lines, ...lines].slice(-maxLines);
        changed();
      },
      moved: moved => { if (mine()) { job.moved = { ...moved }; changed(); } },
    };
    const finish = (result: SshResult<{ version: string }>) => {
      if (!mine()) return;
      job.result = result;
      job.finished = this.now();
      changed();
    };
    changed();
    let outcome: Promise<SshResult<{ version: string }>>;
    try { outcome = launch(sink); } catch (error) { outcome = Promise.reject(error); }
    void outcome.then(finish, (error: Error) => {
      console.error('Image upgrade failed:', error?.message);
      finish({ ok: false, code: 'remote-failed', message: WORKSTATION_COPY.ssh.fail['remote-failed'] });
    });
    return { job: copy(job), attached: false };
  }

  /** Drops the host's ended job; false for none or a running one. */
  dismiss(host: WorkstationId): boolean {
    const job = this.jobs.get(host);
    if (!job?.result) return false;
    this.jobs.delete(host);
    this.notify(host, null);
    return true;
  }
}

/** What the quit gate needs: whether an image upgrade runs, the question, and the quit again once confirmed. */
export type ImageUpgradeQuitDeps = {
  running(): boolean;
  /** 「镜像升级进行中，退出会中断升级」: true to quit anyway; a failure counts as no. */
  confirm(): Promise<boolean>;
  quit(): void;
};

/**
 * Quitting while an image upgrade runs asks first (the quit gives the installer Ctrl-C and loses the outcome). The
 * first `before-quit` listener calls beforeQuit: true = held (the event is prevented, the question is up or being
 * asked); later listeners skip their own quit work while holding(). A confirmed quit is never held again.
 */
export function imageUpgradeQuitGate(deps: ImageUpgradeQuitDeps) {
  let confirmed = false;
  let asking = false;
  return {
    beforeQuit(event: { preventDefault(): void }): boolean {
      if (confirmed || (!asking && !deps.running())) return false;
      event.preventDefault();
      if (asking) return true;
      asking = true;
      void deps.confirm().catch(() => false).then(yes => {
        asking = false;
        if (!yes) return;
        confirmed = true;
        deps.quit();
      });
      return true;
    },
    holding: (): boolean => asking,
  };
}
