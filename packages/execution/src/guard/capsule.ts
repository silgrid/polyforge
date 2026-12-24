import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorText, write } from '@polyforge/kernel';
import * as gitops from '../gitops/index.ts';
import { GitignoreContent } from '../gitops/layout.ts';
import { git } from '../taskrepo/index.ts';
import type { Run } from './model.ts';

export interface CapsuleOptions {
  remoteBase: string;
  sessionID(wi: string): string | undefined;
  history(id: string): unknown[];
  log(line: string): void;
  /** A push failure the caller keeps in memory for the card's reason. */
  onPushFailed?(wi: string, reason: string): void;
  /** A successful push clears an earlier push failure reason (not the close failure). */
  onPushSucceeded?(wi: string): void;
}

const syncMs = 5000;

export class Capsule {
  readonly #options: CapsuleOptions;
  readonly #git: gitops.Opts;
  #retryMs = syncMs;
  constructor(root: string, capsuleDir: string, wi: string, options: CapsuleOptions, eventSink: gitops.EventSink) {
    this.#options = options;
    this.#git = { workItemID: wi, username: wi, secret: '', capsuleDir,
      gitDir: join(dirname(root), 'git', wi + '.git'), remoteURL: `${options.remoteBase.replace(/\/$/, '')}/${wi}.git`,
      carrierAlerts: new gitops.CarrierAlerts(), eventSink };
  }

  #current() {
    const secret = this.#options.sessionID(this.#git.workItemID);
    return secret && { ...this.#git, secret };
  }

  // The claim already owns a frozen lane in the destination. Keep a partial clone and its
  // ledger invisible to recovery until the carrier checkouts and pin have succeeded.
  async checkout(signal?: AbortSignal) {
    const opts = this.#current();
    if (!opts) throw new Error('Capsule requires a claim');
    const { gitDir, capsuleDir } = opts;
    await mkdir(dirname(gitDir), { recursive: true });
    const tmp = await mkdtemp(`${gitDir}-`);
    const staged = { ...opts, gitDir: join(tmp, 'git'), capsuleDir: join(tmp, 'tree') };
    const cleanup = () => rm(tmp, { recursive: true, force: true });
    try {
      await gitops.clone(signal ?? null, staged);
      const tree = staged.capsuleDir;
      await git(tree, 'config', 'user.name', 'polyforge-daemon');
      await git(tree, 'config', 'user.email', 'polyforge-daemon@localhost');
      const run: Run | undefined = existsSync(join(tree, 'run.json')) ? JSON.parse(readFileSync(join(tree, 'run.json'), 'utf8')) : undefined;
      if (run && run.wi !== opts.workItemID) throw new Error('Capsule work item mismatch');
      return { run, cleanup, warn: (kind: string, data: Record<string, unknown>) => opts.eventSink?.(kind, data),
        async restore(dir: string, name: string) {
          const adopt = await gitops.fetchTaskRef(signal ?? null, staged, dir, name);
          const wip = await gitops.fetchTaskWIP(signal ?? null, staged, dir, name);
          return { adopt, wip };
        },
        async install() {
          if (run) await cp(tree, capsuleDir, { recursive: true, filter: path =>
            !['.git', 'run.json', 'claim.json', 'ledger.jsonl'].some(file => path === join(tree, file)) });
          if (existsSync(gitDir)) renameSync(gitDir, `${gitDir}.quarantined.${Date.now()}`);
          renameSync(staged.gitDir, gitDir);
          writeFileSync(join(capsuleDir, '.git'), `gitdir: ${gitDir}\n`);
          writeFileSync(join(capsuleDir, '.gitignore'), GitignoreContent);
          if (run) write(join(capsuleDir, 'ledger.jsonl'), readFileSync(join(tree, 'ledger.jsonl')), 0o600);
        },
      };
    } catch (err) { await cleanup(); throw err; }
  }

  async clearLocks() {
    const { workItemID, gitDir, capsuleDir } = this.#git;
    await gitops.clearIndexLocks(workItemID, gitDir, capsuleDir);
  }

  async publish(run: Run, session?: string, closing = false) {
    const opts = this.#current();
    if (!opts) return;
    const { wi, seq } = run;
    try {
      if (session) {
        const rows = this.#options.history(session);
        if (rows.length) {
          const dir = join(opts.capsuleDir, 'session');
          mkdirSync(dir, { recursive: true });
          write(join(dir, `${session}.jsonl`), Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join('')), 0o600);
        }
      }
      const { sha, pushed, err } = await gitops.commitPush(null, opts, `Run ${wi} at ${seq}`);
      if (closing || !run.session) await gitops.pushTaskWIP(opts, run.status !== 'done', pushed);
      if (err) throw err;
      this.#retryMs = syncMs;
      this.#options.onPushSucceeded?.(wi);
      opts.eventSink?.('published', { wi, seq, sha });
      this.#options.log(`${wi} published ${sha}`);
      return { pushed, retryMs: syncMs };
    } catch (err) {
      const local = gitops.isLocalGitlink(err);
      const kind = local ? 'push_poisoned_local' : 'push_failed';
      this.#retryMs = local ? Math.min(300_000, 2 * this.#retryMs) : syncMs;
      opts.eventSink?.(kind, { wi, seq });
      this.#options.onPushFailed?.(wi, errorText(err));
      this.#options.log(`${wi} ${kind}: ${errorText(err)}`);
      return { pushed: false, retryMs: this.#retryMs };
    }
  }
}
