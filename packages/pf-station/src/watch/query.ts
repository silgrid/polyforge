// query.ts — the holder half of the cross-machine query face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/query.go. Every registered station Cell — runner included — long-polls the signed inbox
// and answers progress/artifact queries from its own local state. Nothing is stored; aihub relays the answer.
//
// Reach: no local entry point — the loop dials out on the Cell's signed machine face (its key stays in the
// station); a step or task agent cannot reach it.

import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { config } from '@polyforge/pf-core';
import { ERROR_CODES, GoRawJSON, marshal, protocol, type api } from '@polyforge/pf-core/contract';
import { asPfError, PfError } from '@polyforge/pf-core/errors';
import { watchFunctions, type WatchCell, type WatchCtx, type WatchDeps } from './deps.ts';
import { goClean, holdsWI } from './util.ts';
import { watchSnapshot } from './watchsnap.ts';

/** Go artifactMaxBytes: the artifact read bound (4 MiB). */
export const artifactMaxBytes = 4 << 20;

/** Go inboxWait: the inbox long-poll (25 s). */
export const inboxWaitMs = 25_000;

/** Go strconv.Quote (fmt %q). */
const goQuote = config.gotext.goQuote;

/**
 * Go queryLoop: long-polls the Cell's "queries" inbox (25 s) and answers each query, until signal aborts. A Cell
 * without a machine face returns at once. Never rejects; a failing inbox is retried every second (the first failure
 * of a streak is written to stderr). An abort ends the loop at once: the long poll in flight settles unobserved
 * (Go's inbox call takes no context either).
 */
export async function queryLoop(cell: WatchCell, signal: AbortSignal, deps: Pick<WatchDeps, 'fns' | 'now'> = {}): Promise<void> {
  const client = cell.face();
  if (client === null) return;
  const ctx: WatchCtx = { cell, fns: deps.fns ?? watchFunctions, now: deps.now ?? (() => new Date()) };
  let failStreak = 0;
  while (!signal.aborted) {
    let inbox: api.MachineInbox;
    try {
      const got = await untilAborted(client.inbox('queries', inboxWaitMs), signal);
      if (got === ABORTED) return;
      inbox = got;
    } catch (err) {
      failStreak++;
      if (failStreak === 1) process.stderr.write(`daemon: machine query inbox: ${errText(err)} (retrying)\n`);
      if (!(await faceSleep(signal, 1000))) return;
      continue;
    }
    failStreak = 0;
    for (const q of inbox.queries ?? []) {
      const body = await answerQuery(ctx, q);
      try {
        await client.answerQuery(q.id, body);
      } catch (err) {
        process.stderr.write(`daemon: answer query ${q.id}: ${errText(err)}\n`);
      }
    }
  }
}

const ABORTED = Symbol('aborted');

/** p, or ABORTED as soon as signal aborts (p's own outcome is then dropped). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      p.catch(() => {});
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Go faceSleep: the loop's abortable pause; false when signal aborted first. */
function faceSleep(signal: AbortSignal, ms: number): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Go answerQuery: one query's answer body — the artifact, or the progress snapshot as raw JSON; a failure as its envelope. */
export async function answerQuery(ctx: WatchCtx, q: api.MachineQuery): Promise<api.QueryAnswerBody> {
  const body: api.QueryAnswerBody = { holder_machine: ctx.cell.machineID };
  if (q.kind === 'artifact') {
    try {
      body.artifact = await readArtifact(ctx, q.work_item, q.artifact_path ?? '');
    } catch (err) {
      body.error = asAPIError(err);
    }
    return body;
  }
  let snap: protocol.WatchSnapshot;
  try {
    snap = await progressSnapshot(ctx, q.work_item);
  } catch (err) {
    body.error = asAPIError(err);
    return body;
  }
  body.snapshot = new GoRawJSON(marshal(protocol.WatchSnapshot, snap));
  return body;
}

/**
 * Go progressSnapshot: exactly the local snapshot the holder's own `pf watch` route serves. It answers the current
 * state immediately: a blocked/needs_input/paused held WI is queryable and never waits for some other state.
 */
export async function progressSnapshot(ctx: WatchCtx, wi: string): Promise<protocol.WatchSnapshot> {
  let [canonical, item] = await ctx.fns.resolveWI(ctx.cell, wi);
  const hubRead = item !== null || canonical === '';
  if (canonical === '') canonical = wi;
  if (!holdsWI(ctx.cell, canonical)) {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `work item ${canonical} is not held by machine ${ctx.cell.machineID}`);
  }
  return watchSnapshot(ctx, canonical, item, hubRead, 0);
}

/** Go readArtifact: one artifact of a work item this Cell holds, from its capsule's artifacts/ (bounded, regular files only). */
export async function readArtifact(ctx: WatchCtx, wi: string, rel: string): Promise<api.ArtifactAnswer> {
  const { cell } = ctx;
  let [canonical, item] = await ctx.fns.resolveWI(cell, wi);
  if (canonical === '') canonical = wi;
  if (item === null) {
    try {
      const it = await cell.hub.getWorkItem(canonical);
      item = it;
      if (it.id !== '') canonical = it.id;
    } catch {
      // unreadable: no record
    }
  }
  if (!holdsWI(cell, canonical)) {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `work item ${canonical} is not held by machine ${cell.machineID}`);
  }
  const dir = capsuleDirOf(ctx, canonical, item);
  if (dir === '') throw new PfError(ERROR_CODES.ErrCoreNotFound, `no capsule directory for work item ${canonical}`);
  const target = await safeArtifactPath(dir, rel);
  let info;
  try {
    info = await lstat(target);
  } catch {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `artifact ${goQuote(rel)} not found`);
  }
  if (!info.isFile()) throw new PfError(ERROR_CODES.ErrCoreBadInput, `artifact ${goQuote(rel)} is not a regular file`);
  if (info.size > artifactMaxBytes) {
    throw new PfError(ERROR_CODES.ErrCoreTooLarge, `artifact ${goQuote(rel)} is ${info.size} bytes; the read bound is ${artifactMaxBytes}`);
  }
  const content = await readFile(target);
  return { work_item: canonical, slug: item?.slug ?? '', status: item?.status ?? '', path: rel, content };
}

/** Go strings.TrimSpace(s) == "": only Unicode white space (unicode.IsSpace; not U+FEFF). */
function blank(s: string): boolean {
  return /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/.test(s);
}

/**
 * Go safeArtifactPath: a capsule-relative artifact path validated — relative, cleaned, no .., no absolute, resolved
 * under <capsule>/artifacts/ and (when it exists) outside any symlink escape. Answers the resolved path.
 */
export async function safeArtifactPath(capsuleDir: string, rel: string): Promise<string> {
  if (blank(rel)) throw new PfError(ERROR_CODES.ErrCoreBadInput, 'artifact path is required');
  if (isAbsolute(rel)) throw new PfError(ERROR_CODES.ErrCoreBadInput, 'artifact path must be capsule-relative');
  const clean = goClean(rel);
  if (clean === '.' || clean === '..' || clean.startsWith('../')) {
    throw new PfError(ERROR_CODES.ErrCoreBadInput, 'artifact path must stay under artifacts/ (no .. components)');
  }
  const root = goClean(join(capsuleDir, 'artifacts'));
  const target = goClean(join(root, clean));
  if (!target.startsWith(root + '/')) throw new PfError(ERROR_CODES.ErrCoreBadInput, 'artifact path escapes artifacts/');
  let rootEval: string;
  try {
    rootEval = await realpath(root);
  } catch {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, 'capsule has no artifacts/ directory');
  }
  let targetEval: string;
  try {
    targetEval = await realpath(target);
  } catch {
    throw new PfError(ERROR_CODES.ErrCoreNotFound, `artifact ${goQuote(rel)} not found`);
  }
  if (!targetEval.startsWith(rootEval + '/')) {
    throw new PfError(ERROR_CODES.ErrCoreBadInput, 'artifact path follows a symlink outside artifacts/');
  }
  return targetEval;
}

/**
 * Go capsuleDirOf: the work item's capsule — its job's, else capsules/<path name> under the project's mapped
 * workspace (Go reads d.cfg.Mapping; the TS Cell's mapping is its plan()); "" when neither names one.
 */
export function capsuleDirOf(ctx: WatchCtx, wi: string, item: api.WorkItem | null): string {
  const ji = ctx.cell.rt.info(wi);
  if (ji !== null && ji.capsuleDir !== '') return ji.capsuleDir;
  const plan = ctx.cell.plan();
  if (item !== null && plan !== null) {
    try {
      return join(plan.workspaceFor(item.project), 'capsules', ctx.fns.pathName(item.slug, wi));
    } catch {
      return '';
    }
  }
  return '';
}

/** Go asAPIError: a PfError's envelope, anything else DAEMON-500 with its message. */
export function asAPIError(err: unknown): api.Error {
  const pe = asPfError(err);
  if (pe !== null) return pe.toAPIError();
  return { code: ERROR_CODES.ErrDaemonInternal, detail: errText(err) };
}
