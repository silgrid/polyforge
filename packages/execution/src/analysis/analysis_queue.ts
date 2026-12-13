// analysis_queue.ts — the pending-analysis queue and the scheduler behind POST /analysis/enqueue (polyforge#286 dev.29
// E7; Go: internal/polyforge/daemon/analysis_queue.go, polyforge#72 AC2). `pf file create` (a human session's CLI)
// asks THIS station to schedule one analysis task for a fresh execution ticket whose lane requires acceptance and
// whose body carries no `## 分析` section (ruling 2). When the task lane cannot take it — the Host's task bound is
// full, this Cell's execution plane is disabled, or a connection rotation is draining (ruling 12) — the request is
// queued: a persisted FIFO per Cell (<dataDir>/analysis-queue.json, atomic write, a corrupt copy set aside), replayed
// at start. Every Cell's dispatch tick retries its own queue, so ANY Cell's queued analysis wakes within one tick of a
// Host slot freeing, in enqueue order. A ticket that went terminal, or gained an analysis section meanwhile, has its
// entry dropped at dispatch (ruling 12's cleanup).
//
// The spawned task is an ordinary task-lane record: its spec.analysis_of binds the ticket (the narrow write path is
// the only reader), its candidates are resolved by the manager, its budgets are the task lane's defaults (ruling 4).
//
// Rounds: a create-time analysis registers the ticket's round at the AIHub (rounds.ts) before it spawns or queues, and
// a replayed entry whose round this station no longer holds registers again at dispatch; a ticket another machine is
// analyzing is not scheduled (the answer names that machine and round). An entry dropped without a spawn releases
// its round.
//
// Shutdown (W72): see face.ts. The walk stops at its entry and after every await once the station stops, and the
// spawn itself re-checks right before the manager call (Go checked only at the walk's entry, :395).
//
// Not ported: analysis_queue.go:520's `|| t.Spec.Synchronous` (TS-SPLIT §9.1 E-4: no synchronous task remains).

import { readFile, rename } from 'node:fs/promises';
import { writeAsync, PfError, asPfError } from '@polyforge/kernel';
import { requestText, trimSpace } from '../request.ts';
import { ERROR_CODES, compact, encodeDocument, formatTime, indent, type api, wistatus } from '@polyforge/contract/host';
import { conciseRule, taskProhibitedActions } from '../../../session/src/harness/index.ts';
import { requiresAcceptance, type Lane } from '@polyforge/pf-core/workflow';
import { analysisItemCount } from '../index.ts';
import { analysisUnconfirmed, hasAnalysis } from '../../../contract/index.ts';
import { ErrClosed, ErrLimit, ErrorCancelled, ErrorTransientCapped, StateCapped, StateCompleted, StateFailed, StateInterrupted, type Task } from '../../../session/src/task/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { shuttingDownText } from '../resources/index.ts';
import { answerError, answerJSON, type RouteRequest } from '@polyforge/contract/host';
import { analysisComponentsSection } from './analysis_components.ts';
import { headClonesSection, prepareHeadClones } from './head_clone.ts';
import { AnalysisPrompt, PlanReviewPrompt } from './analysis_prompt.ts';
import { ModePlanReview, ModeReplan, ModeUpdate, StatusDraft, applyDecision, decideTicket, onAnalysisCompleted, preparedByAnalysis, suggestsLane } from './prep.ts';
import { redoEntryNeeds, runningAnalysisTask } from './analysis_redo.ts';
import type { AnalysisFace } from './face.ts';
import { RoundRefused, newAnalysisRoundID } from './rounds.ts';
import { taskWorkDir } from './tasks.ts';

/** Go analysisQueueFile: the persisted queue's name under the Cell's data dir, beside the submit queue's file. */
export const analysisQueueFile = 'analysis-queue.json';

/**
 * Go analysisEntry: one queued analysis request. retries counts how often a stopped station re-queued an interrupted
 * analysis of this ticket (ruling 13's cap of 2); redo_request_id marks an explicit redo round (polyforge#233) — the
 * request id its pending marker carries until the task's first write replaces it.
 */
export interface AnalysisEntry {
  work_item_id: string;
  project: string;
  enqueued_at: string;
  retries: number;
  redo_request_id?: string;
  /** a round's later task: update (after answers or review notes) or plan_review; "" = a first analysis */
  mode?: string;
  /** the plan review's round */
  round?: number;
}

function queueEntry(value: unknown): AnalysisEntry {
  if (value === null) value = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid analysis entry');
  const fields = Object.fromEntries(Object.entries(value).map(([k, v]) => [k.toLowerCase(), v]));
  const text = (key: string) => {
    const s: unknown = fields[key] ?? '';
    if (typeof s !== 'string') throw new Error(`invalid ${key}`);
    return s;
  };
  const count = (key: string) => {
    const n: unknown = fields[key] ?? 0;
    if (typeof n !== 'number' || !Number.isInteger(n)) throw new Error(`invalid ${key}`);
    return n;
  };
  const entry: AnalysisEntry = {
    work_item_id: text('work_item_id'), project: text('project'), enqueued_at: text('enqueued_at'), retries: count('retries'),
  };
  const redo = text('redo_request_id'), mode = text('mode'), round = count('round');
  if (redo) entry.redo_request_id = redo;
  if (mode) entry.mode = mode;
  if (round) entry.round = round;
  return entry;
}

/** Refused once the face closed (W72: no queue write lands after the station's shutdown). */
export class ErrQueueClosed extends Error {
  constructor() {
    super(`${analysisQueueFile}: the station is shutting down — no queue write after its close`);
    this.name = 'ErrQueueClosed';
  }
}

/**
 * Go analysisQueue: the Cell's persisted pending-analysis FIFO. Every mutation is synchronous (one event loop: Go's
 * q.mu); the writes it causes run one at a time, each writing the entries as they stand when it starts, so the file
 * always ends on the latest state.
 */
export class AnalysisQueue {
  readonly path: string;
  readonly #log: (line: string) => void;
  /** null = Go's nil slice (written as null) */
  #entries: AnalysisEntry[] | null = null;
  /** the entries a walk is spawning right now (an interrupted task's re-queue takes their place: see add) */
  readonly #dispatching = new WeakSet<AnalysisEntry>();
  #chain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(path: string, log: (line: string) => void) {
    this.path = path;
    this.#log = log;
  }

  /** Go load: the previous run's file (missing = none; unparsable = set aside as .corrupt and logged, never fatal). */
  async load(): Promise<void> {
    let raw: Buffer;
    try {
      raw = await readFile(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.#log(`daemon: ${analysisQueueFile} unreadable: ${(e as Error).message}`);
      return;
    }
    try {
      const st = JSON.parse(raw.toString('utf8'));
      if (typeof st !== 'object' || Array.isArray(st)) throw new Error('invalid analysis queue');
      const key = Object.keys(st ?? {}).findLast(k => k.toLowerCase() === 'entries');
      this.#entries = key ? st[key]?.map(queueEntry) ?? null : null;
    } catch (e) {
      await rename(this.path, this.path + '.corrupt').catch(() => {});
      this.#log(`daemon: ${analysisQueueFile} unparsable (set aside as .corrupt): ${(e as Error).message}`);
      return;
    }
  }

  /** The entries as they stand (copies). */
  entries(): AnalysisEntry[] {
    return (this.#entries ?? []).map((e) => ({ ...e }));
  }

  /** Go head: the oldest entry (null = none). The object itself: drop and markDispatching take it back. */
  head(): AnalysisEntry | null {
    return this.#entries?.[0] ?? null;
  }

  /** Go empty. */
  empty(): boolean {
    return (this.#entries?.length ?? 0) === 0;
  }

  /** Go has: whether a request for wi waits (a redo or a create/retry). */
  has(wi: string): boolean {
    return (this.#entries ?? []).some((e) => e.work_item_id === wi);
  }

  /** Go add: appends e (a work item never queues twice); a persist failure is logged, never undoes the in-memory entry. */
  add(e: AnalysisEntry): Promise<boolean> {
    return this.#add(e, false);
  }

  /**
   * The re-queue of an interrupted analysis (onAnalysisTaskTerminal): add, except that the entry a walk is spawning
   * right now is REPLACED in place (TS) — a shutdown caught that spawn mid-flight and interrupted the task before the
   * walk saw its answer; the walk's drop after the spawn goes by identity and leaves the re-queue alone.
   */
  requeue(e: AnalysisEntry): Promise<boolean> {
    return this.#add(e, true);
  }

  async #add(e: AnalysisEntry, replaceDispatching: boolean): Promise<boolean> {
    this.#refuseClosed();
    const list = (this.#entries ??= []);
    const i = list.findIndex((x) => x.work_item_id === e.work_item_id);
    if (i >= 0) {
      if (!replaceDispatching || !this.#dispatching.has(list[i]!)) return false;
      list[i] = e;
    } else {
      list.push(e);
    }
    try {
      await this.#persist();
    } catch (err) {
      this.#log(`daemon: ${analysisQueueFile} persist failed: ${(err as Error).message}`);
    }
    return true;
  }

  /** Go addRedo: like add, but a persist failure removes the entry again and rejects (the round is refused). */
  async addRedo(e: AnalysisEntry): Promise<boolean> {
    this.#refuseClosed();
    const list = (this.#entries ??= []);
    if (list.some((x) => x.work_item_id === e.work_item_id)) return false;
    list.push(e);
    await this.#persist(() => {
      const at = this.#entries?.indexOf(e) ?? -1;
      if (at >= 0) this.#entries!.splice(at, 1);
    });
    return true;
  }

  /** Go dropRequest: removes wi's request (requestID non-empty narrows it to that redo round); persist failures logged. */
  async dropRequest(wi: string, requestID: string): Promise<void> {
    this.#refuseClosed();
    if (this.#entries !== null) {
      this.#entries = this.#entries.filter((e) => !(e.work_item_id === wi && (requestID === '' || e.redo_request_id === requestID)));
    }
    try {
      await this.#persist();
    } catch (err) {
      this.#log(`daemon: ${analysisQueueFile} persist failed (redo rollback): ${(err as Error).message}`);
    }
  }

  /**
   * Go dropHead: removes the entry a walk judged (the head it read — by identity: an entry replaced meanwhile stays)
   * and persists; reason rides only the log of a persist failure.
   */
  async drop(e: AnalysisEntry, reason: string): Promise<void> {
    this.#refuseClosed();
    this.#dispatching.delete(e);
    const at = this.#entries?.indexOf(e) ?? -1;
    if (at < 0) return;
    this.#entries!.splice(at, 1);
    try {
      await this.#persist();
    } catch (err) {
      this.#log(`daemon: ${analysisQueueFile} persist failed (${reason}): ${(err as Error).message}`);
    }
  }

  /** Marks e as being spawned by a walk (on: true) or no longer (on: false). */
  markDispatching(e: AnalysisEntry, on: boolean): void {
    if (on) this.#dispatching.add(e);
    else this.#dispatching.delete(e);
  }

  /** Refuses every later write and resolves once the last write in flight landed (W72). */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#chain;
  }

  #refuseClosed(): void {
    if (this.#closed) throw new ErrQueueClosed();
  }

  /** Go persistLocked: the file rewritten atomically (0600), one write at a time; onFail runs inside the write's turn. */
  #persist(onFail?: () => void): Promise<void> {
    const run = async (): Promise<void> => {
      const entries = this.#entries?.map(queueEntry) ?? null;
      const blob = indent(compact(JSON.stringify({ version: 1, entries })), '', '  ');
      try {
        await writeAsync(this.path, Buffer.from(blob), 0o600);
      } catch (err) {
        onFail?.();
        throw err;
      }
    };
    const p = this.#chain.then(run);
    this.#chain = p.catch(() => {});
    return p;
  }
}

/** The answer of one analysis route: Go writeJSON(w, 200, map[string]any{…}) — a Go map, keys sorted. */
export function answerState(fields: Record<string, string>): EngineResponse {
  return answerJSON(200, encodeDocument(fields));
}

/** A spawn the stopping station refuses (W72): retryable — the entry stays queued and the restart replays it. */
export class ErrStopping extends PfError {
  constructor() {
    super(ERROR_CODES.ErrDaemonGone, shuttingDownText);
    this.name = 'ErrStopping';
  }
}

/** Go errNotNeeded: a dispatch-time drop (terminal, analyzed or unbound since the enqueue); never logged as an error. */
export class ErrNotNeeded extends Error {
  constructor() {
    super('the ticket needs no analysis anymore');
    this.name = 'ErrNotNeeded';
  }
}

/**
 * Go analysisRetryable: whether err is a reason an analysis is queued rather than dropped — the task lane's bound,
 * this Cell's disabled plane or a pending rotation (DAEMON-409), and (TS, W72) the stopping station: ErrClosed, the
 * shutdown latch (DAEMON-410).
 */
export function analysisRetryable(err: unknown): boolean {
  if (err instanceof ErrLimit || err instanceof ErrClosed || err instanceof ErrStopping) return true;
  const ae = asPfError(err);
  return ae !== null && (ae.code === ERROR_CODES.ErrDaemonConflict || ae.code === ERROR_CODES.ErrDaemonGone);
}

/** The ticket body ("" for none). */
export function contentOf(item: api.WorkItem): string {
  return item.content ?? '';
}

/**
 * Go analysisNeeds: whether the ticket's CURRENT record needs an analysis — an execution ticket (a bundle) on a lane
 * that requires acceptance, not terminal, whose body carries no analysis section; a re-queued entry (retries > 0,
 * polyforge#115) also when the section is the unconfirmed draft an interrupted analysis left behind.
 */
export function analysisNeeds(face: AnalysisFace, item: api.WorkItem, retries: number): boolean {
  if (wistatus.isTerminal(item.status)) return false;
  const content = contentOf(item);
  const needs = !hasAnalysis(content) || (retries > 0 && analysisUnconfirmed(content));
  return needs && preparedByAnalysis(face, item);
}

/**
 * Go analysisPrompt: the whole stdin one analysis candidate runs with — the prohibited actions, the concise rule, the
 * template, the component division, the default-branch clones a task's prompt names, then the ticket body (whose
 * `## 分析` section is the current draft).
 */
export async function analysisPrompt(face: AnalysisFace, item: api.WorkItem, mode = '', clones = ''): Promise<string> {
  const dir = taskWorkDir(face, item.project);
  const head = clones !== '' ? '\n\n---\n\n' + clones : '';
  if (mode === ModePlanReview) return taskProhibitedActions(dir) + '\n' + conciseRule() + '\n' + PlanReviewPrompt + head + '\n\n---\n\n# 工单\n\n' + contentOf(item);
  let p = taskProhibitedActions(dir) + '\n' + conciseRule() + '\n' + AnalysisPrompt;
  if (mode === ModeUpdate) p += '\n\n---\n\n' + updateRoundNote;
  if (mode === ModeReplan) p += '\n\n---\n\n' + replanRoundNote;
  const components = await analysisComponentsSection(face, item, dir);
  if (components !== '') p += '\n\n---\n\n' + components;
  const lanes = lanesSection(face, item.project);
  if (lanes !== '') p += '\n\n---\n\n' + lanes;
  return p + head + '\n\n---\n\n# 工单\n\n' + contentOf(item);
}

/** The lanes section of an analysis prompt: each lane a work item of project may be bound to, its description and fits. */
export function lanesSection(face: AnalysisFace, project: string): string {
  let lanes: Lane[];
  try {
    lanes = face.ports.lanesOf?.(project) ?? [];
  } catch {
    lanes = [];
  }
  lanes = lanes.filter((l) => l.requiresAcceptance());
  if (lanes.length === 0) return '';
  const rows = lanes.map((l) => {
    const f = l.fits;
    const fits = f === null ? '无（适用条件只看描述）'
      : [f.confPaths !== '' ? `改动只落在各仓库用 ${f.confPaths} 声明的路径里` : '', (f.paths?.length ?? 0) > 0 ? `改动路径匹配 ${f.paths!.join('、')}` : '',
        f.maxFiles > 0 ? `最多 ${f.maxFiles} 个文件` : ''].filter((x) => x !== '').join('；');
    return `- \`${l.name}\`：${l.description}\n  适用条件（fits）：${fits}`;
  });
  return '# 可用车道\n\n第 9 项的「建议车道」从这里挑一条：\n\n' + rows.join('\n') + '\n';
}

/** What a replan round is told beside the template. */
export const replanRoundNote =
  '# 本轮：重新规划\n\n这张票运行中改了目标或验收（或者人让搁置的票换个方向），已回到草稿。上一轮的分析归档在 `## 历次分析`；' +
  '上一轮运行留下的票分支和改动保留在仓库里，是这一轮的输入：先看它已经做了什么，再按新的目标和验收重写计划，' +
  '能沿用的写进第 7 项，要推翻的说明理由。\n';

/** What an update round is told beside the template. */
export const updateRoundNote =
  '# 本轮：更新分析\n\n票的 `## 已定` 一节有人的回答，或 `## 方案审查` 一节有审查意见。在 `## 分析` 现有草稿上更新，不要从头重写：' +
  '已回答的问题从第 8 项移进第 7 项（写明按谁的回答定）；按回答和审查意见修订验收、风险和方案；新的问题只在命中触发清单时才进第 8 项。\n';

/**
 * Go analysisPromptFor (task.Config.PromptFor): an analysis task's every candidate is prompted from the ticket as it
 * stands NOW — re-read, so a candidate that takes over continues its predecessor's draft (AC10); a failed re-read
 * falls back to the spawn-time prompt. Any other task answers "" (the spec's prompt). The default-branch clones are
 * made here, the first time a candidate is prompted (head_clone.ts).
 */
export async function analysisPromptFor(face: AnalysisFace, t: Task): Promise<string> {
  const wi = t.spec.analysis_of ?? '';
  if (wi === '') return '';
  try {
    const item = await face.ports.hub.getWorkItem(wi);
    return await analysisPrompt(face, item, t.spec.analysis_mode ?? '', headClonesSection(await prepareHeadClones(face, t)));
  } catch {
    return t.spec.prompt ?? '';
  }
}

/**
 * Go analysisSpawn: starts one analysis task for the CURRENT record (already read and judged by the caller). Rejects
 * ErrNotNeeded when the ticket needs none anymore, ErrStopping when the station stops (W72: judged right before the
 * manager call), and the manager's own refusals.
 */
export async function analysisSpawn(face: AnalysisFace, item: api.WorkItem, retries: number, entry: AnalysisEntry | null): Promise<Task> {
  if (!analysisNeeds(face, item, retries)) throw new ErrNotNeeded();
  return spawnAnalysis(face, item, retries, entry);
}

/**
 * The one spawn of an analysis task (Go analysisSpawn's tail and analysisSpawnRedo): the prompt, then — with no await
 * between the check and the call — the stop check and tasks.spawn. entry, when the spawn serves a queued entry, is
 * marked as being dispatched for the duration (see AnalysisQueue.add).
 */
export async function spawnAnalysis(face: AnalysisFace, item: api.WorkItem, retries: number, entry: AnalysisEntry | null, mode = entry?.mode ?? '', round = entry?.round ?? 0): Promise<Task> {
  const prompt = await analysisPrompt(face, item, mode);
  const goal = Array.from((item.goal ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim()).slice(0, 120).join('');
  const title = `分析 ${item.slug || item.id}${goal ? `：${goal}` : ''}`;
  if (face.stopping()) throw new ErrStopping();
  const tasks = face.boundTasks();
  if (entry !== null) face.queue.markDispatching(entry, true);
  try {
    return await tasks.spawn({
      project: item.project, prompt, title, analysis_of: item.id, analysis_retries: retries,
      ...(mode !== '' ? { analysis_mode: mode } : {}), ...(round > 0 ? { analysis_round: round } : {}),
    });
  } catch (err) {
    if (entry !== null) face.queue.markDispatching(entry, false);
    throw err;
  }
}

/**
 * Go analysisLaneBlocked: whether the task lane cannot take an analysis now — a full bound, a disabled execution
 * plane or a pending rotation — judged locally, with no hub call (the spawn's own refusals re-check it).
 */
export function analysisLaneBlocked(face: AnalysisFace): boolean {
  const s = face.ports.slots;
  return s.running() >= s.max() || face.ports.execDisabledRefusal() !== null || face.ports.drainRefusal() !== null;
}

/**
 * Go walkAnalysis: the one drain loop (the caller holds the walk lock). The head entry whose ticket still needs it
 * spawns; one that does not is dropped; one the lane cannot take stays queued and stops the walk. W72: nothing is
 * spawned once the station stops — checked at the entry, after every await and right before the spawn.
 */
export async function walkAnalysis(face: AnalysisFace): Promise<void> {
  if (face.stopping()) return;
  const q = face.queue;
  const log = face.ports.log;
  let swept = false;
  for (;;) {
    const head = q.head();
    if (head === null) return;
    // the lane gate before any hub read; a blocked lane's queue is read only for ruling 12's cleanup, at most once
    // per DrainInterval (review r1#4)
    const blocked = analysisLaneBlocked(face);
    if (blocked && !swept) {
      const now = face.now().getTime();
      if (now - face.sweptAt < face.ports.drainIntervalMs) return;
      face.sweptAt = now;
      swept = true;
    }
    // a redo entry exists before its ticket CAS: while its route still prepares it, the walk leaves the head alone
    const redoID = head.redo_request_id ?? '';
    if (redoID !== '' && face.redoPreparing(head.work_item_id, redoID)) return;
    let item: api.WorkItem;
    try {
      item = await face.ports.hub.getWorkItem(head.work_item_id);
    } catch (err) {
      // a ticket the station can never read would block every entry behind it: dropped, loudly
      const ae = asPfError(err);
      if (ae !== null && (ae.code === ERROR_CODES.ErrCoreNotFound || ae.code === ERROR_CODES.ErrCoreForbidden)) {
        if (face.stopping()) return;
        log(`daemon: analysis queue: ${head.work_item_id} cannot be read (${(err as Error).message}) — entry dropped`);
        await dropReleasing(face, head, 'the ticket cannot be read');
        continue;
      }
      return;
    }
    if (face.stopping()) return;
    if ((head.mode ?? '') !== '' && redoID === '') {
      // a round's later task: it stands while this station holds the round and the ticket still prepares
      if (!face.rounds.has(head.work_item_id) || !roundEntryNeeds(item)) {
        await q.drop(head, 'the round ended or the ticket moved on');
        continue;
      }
      if (blocked) return;
      const err = await settle(spawnAnalysis(face, item, head.retries, head));
      if (err === null) {
        await q.drop(head, head.mode + ' dispatched');
        continue;
      }
      if (analysisRetryable(err)) return;
      log(`daemon: ${head.mode ?? ''} task of ${head.work_item_id} dropped: ${(err as Error).message}`);
      await q.drop(head, 'dropped: ' + (err as Error).message);
      continue;
    }
    if (redoID !== '') {
      if (!redoEntryNeeds(item, redoID)) {
        await dropReleasing(face, head, 'the redo round was confirmed or the ticket moved on');
        continue;
      }
      if (blocked) return;
      const running = await runningAnalysisTask(face, item.id);
      if (face.stopping()) return;
      if (running !== '') {
        await q.drop(head, 'an analysis is already running: ' + running);
        continue;
      }
      const round = await entryRound(face, head);
      if (round === 'retry') return;
      if (round === 'dropped') continue;
      const err = await settle(spawnAnalysis(face, item, head.retries, head));
      if (err === null) {
        await q.drop(head, 'redo dispatched');
        continue;
      }
      if (analysisRetryable(err)) return;
      log(`daemon: redo analysis of ${head.work_item_id} dropped: ${(err as Error).message}`);
      await dropReleasing(face, head, 'dropped: ' + (err as Error).message);
      continue;
    }
    if (!analysisNeeds(face, item, head.retries)) {
      await dropReleasing(face, head, 'no longer needs an analysis');
      continue;
    }
    if (blocked) return;
    const round = await entryRound(face, head);
    if (round === 'retry') return;
    if (round === 'dropped') continue;
    const err = await settle(analysisSpawn(face, item, head.retries, head));
    if (err === null || err instanceof ErrNotNeeded) {
      // dispatched — or the ticket changed between the two reads: the head entry is gone either way
      await q.drop(head, 'dispatched');
      continue;
    }
    if (analysisRetryable(err)) return;
    // anything else (an unmapped project, no task models declared) will not fix itself: dropped loudly, once
    log(`daemon: analysis of ${head.work_item_id} dropped: ${(err as Error).message}`);
    await dropReleasing(face, head, 'dropped: ' + (err as Error).message);
  }
}

/** Drops the head entry a walk judged and releases its ticket's round (no task of it runs here). */
async function dropReleasing(face: AnalysisFace, head: AnalysisEntry, reason: string): Promise<void> {
  const round = face.rounds.requestID(head.work_item_id);
  await face.queue.drop(head, reason);
  if (round !== '' && !face.queue.has(head.work_item_id)) await face.rounds.release(head.work_item_id, round);
}

/**
 * The head entry's round before its spawn: the one this station holds, or — a replayed entry after a restart, or one
 * whose round was lost — a new registration (a redo keeps its request id, the one its marker carries). A ticket held
 * elsewhere drops the entry loudly ('dropped'); an AIHub that cannot answer now leaves it queued ('retry').
 */
async function entryRound(face: AnalysisFace, head: AnalysisEntry): Promise<'ok' | 'retry' | 'dropped'> {
  const wi = head.work_item_id;
  if (face.rounds.has(wi)) return 'ok';
  try {
    await face.rounds.register(wi, head.redo_request_id ?? newAnalysisRoundID());
    return 'ok';
  } catch (err) {
    if (!(err instanceof RoundRefused)) {
      face.ports.log(`daemon: analysis queue: ${wi}: ${(err as Error).message}`);
      return 'retry';
    }
    if (face.stopping()) return 'retry';
    face.ports.log(`daemon: analysis of ${wi} dropped: ${(err as Error).message}`);
    await face.queue.drop(head, 'the round is held elsewhere');
    return 'dropped';
  }
}

/** Whether a round's later task still has a ticket to serve: an execution ticket still in draft. */
function roundEntryNeeds(item: api.WorkItem): boolean {
  return (trimSpace(item.bundle_name ?? '') !== '' || suggestsLane(item)) && item.status === wistatus.StatusDraft;
}

/**
 * ContinueRound: the round's next task (a plan review or an update analysis) — spawned at once when the task lane
 * takes it, else queued behind what waits; the round stays held either way.
 */
export async function continueRound(face: AnalysisFace, wi: string, project: string, mode: string, round: number): Promise<void> {
  const entry: AnalysisEntry = { work_item_id: wi, project, enqueued_at: formatTime(face.now()), retries: 0, mode, ...(round > 0 ? { round } : {}) };
  if (!face.queue.empty() || analysisLaneBlocked(face)) {
    await face.queue.add(entry);
    void face.dispatch();
    return;
  }
  const item = await face.ports.hub.getWorkItem(wi);
  try {
    await spawnAnalysis(face, item, 0, null, mode, round);
  } catch (err) {
    if (!analysisRetryable(err)) throw err;
    await face.queue.add(entry);
  }
}

/** p's rejection (null when it fulfilled). */
async function settle(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return null;
  } catch (err) {
    return err ?? new Error('rejected');
  }
}

/** The mode and round a re-queued later task of a round keeps. */
function roundOf(t: Task): Partial<AnalysisEntry> {
  const mode = t.spec.analysis_mode ?? '';
  if (mode === '') return {};
  return { mode, ...((t.spec.analysis_round ?? 0) > 0 ? { round: t.spec.analysis_round } : {}) };
}

/** Go analysisRequeueCap: ruling 13 — an interrupted analysis is re-queued at most twice; the third comments and stops. */
export const analysisRequeueCap = 2;

/**
 * Go onAnalysisTaskTerminal (the analysis half of the manager's OnTerminal, AC5): a stopped analysis never disappears
 * silently — capped, failed and interrupted analyses leave ONE comment naming the task, the state and the draft's item
 * count; an interrupted one (not an owner's cancel) is re-queued, at most analysisRequeueCap times. A completed one
 * comments nothing (its gate is the unconfirmed marker). Comment and re-queue failures are logged, never the task's.
 * G9FIX (owner ruling 2026-12-05): one the wall budget ended during an upstream outage (ErrorTransientCapped) is
 * re-queued once — only a first analysis, one no re-queue started — and a later one capped the same way stops.
 */
export async function onAnalysisTaskTerminal(face: AnalysisFace, t: Task): Promise<void> {
  const wi = t.spec.analysis_of ?? '';
  if (wi === '') return;
  if (t.state === StateCompleted) {
    await onAnalysisCompleted(face, t);
    return;
  }
  if (t.state !== StateCapped && t.state !== StateFailed && t.state !== StateInterrupted) return;
  const cancelled = t.state === StateInterrupted && t.error === ErrorCancelled;
  let state = '截停';
  if (t.state === StateFailed) state = '失败';
  else if (cancelled) state = '被取消（`pf task cancel`）';
  else if (t.state === StateInterrupted) state = '被中断';
  let items = 0;
  try {
    const item = await face.ports.hub.getWorkItem(wi);
    if (item.content !== null && item.content !== undefined) items = analysisItemCount(item.content);
  } catch {
    items = 0;
  }
  let body = `分析任务 ${t.id} ${state}：已写到第 ${items} 项（按 1–7 编号），已写部分保留在 \`## 分析\`。`;
  const outage = t.state === StateCapped && t.error === ErrorTransientCapped;
  if (outage) {
    body += '截停原因：候选模型全部临时失败（限流或上游不可用），墙钟预算用完。';
    if ((t.spec.analysis_retries ?? 0) === 0) {
      try {
        await face.queue.requeue({ work_item_id: wi, project: t.spec.project, enqueued_at: formatTime(face.now()), retries: 1, ...roundOf(t) });
      } catch (err) {
        face.ports.log(`daemon: analysis ${t.id} of ${wi}: the re-queue failed: ${(err as Error).message}`);
      }
      body += '已重新入队一次，接着已写的部分继续。';
    } else {
      body += '已自动重排过一次，不再重排；需要时请手动分析并写入。';
    }
  } else if (cancelled) {
    body += '不自动重派；需要时请重新安排或手动分析并写入。';
  } else if (t.state === StateInterrupted) {
    const n = (t.spec.analysis_retries ?? 0) + 1;
    if (n <= analysisRequeueCap) {
      try {
        await face.queue.requeue({ work_item_id: wi, project: t.spec.project, enqueued_at: formatTime(face.now()), retries: n, ...roundOf(t) });
      } catch (err) {
        face.ports.log(`daemon: analysis ${t.id} of ${wi}: the re-queue failed: ${(err as Error).message}`);
      }
      body += `已重新入队，接着已写的部分继续（第 ${n}/${analysisRequeueCap} 次重试）。`;
    } else {
      body += '重试已达上限（2 次），不再自动重派；需要时请手动分析并写入。';
    }
  }
  try {
    await face.ports.hub.do('POST', '/api/v1/work-items/' + wi + '/comments', { body });
  } catch (err) {
    face.ports.log(`daemon: analysis ${t.id} of ${wi}: the failure comment failed: ${(err as Error).message}`);
  }
}


/**
 * Go analysisEnqueueRoute: POST /analysis/enqueue {work_item_id, project}. The ticket is re-read and re-judged here
 * (the station's own gate): one that needs none answers not_needed. Otherwise it is scheduled at once when the lane
 * takes it, or queued (persisted) when only the bound, the disabled plane or a pending rotation hold it — and (W72)
 * while the station stops: persisted, never spawned. Any other failure answers state failed with the reason.
 */
export async function analysisEnqueueRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const body = requestText(req.body, ['work_item_id', 'project']);
  const wi = body.work_item_id ?? '';
  const project = body.project ?? '';
  if (trimSpace(wi) === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'work_item_id is required');
  let item: api.WorkItem;
  try {
    item = await face.ports.hub.getWorkItem(wi);
  } catch (err) {
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  if (!analysisNeeds(face, item, 0)) {
    if (analyzedByHand(face, item)) return decideHandWritten(face, item);
    return answerState({ state: 'not_needed' });
  }
  // the ticket's round first: one another machine holds leaves the ticket unscheduled, naming who holds it (a round
  // this station already holds — a request queued or a task running here — carries on as before)
  const round = face.rounds.has(item.id) ? '' : newAnalysisRoundID();
  if (round !== '') {
    try {
      await face.rounds.register(item.id, round);
    } catch (err) {
      return answerState({ state: 'failed', detail: (err as Error).message });
    }
  }
  const entry = (): AnalysisEntry => ({ work_item_id: wi, project, enqueued_at: formatTime(face.now()), retries: 0 });
  // entries already wait: the request queues behind them (AC2's order), and the walk dispatches what the lane takes
  if (!face.queue.empty()) {
    await face.queue.add(entry());
    await face.dispatch();
    return answerState({ state: 'queued' });
  }
  let err: unknown = null;
  try {
    const tk = await analysisSpawn(face, item, 0, null);
    return answerState({ state: 'scheduled', task_id: tk.id });
  } catch (e) {
    err = e;
  }
  if (analysisRetryable(err)) {
    await face.queue.add(entry());
    return answerState({ state: 'queued' });
  }
  if (round !== '') await face.rounds.release(item.id, round);
  return answerState({ state: 'failed', detail: (err as Error).message });
}

/** A draft whose analysis a person or a session wrote itself (no analysis marker): decided as it is. */
function analyzedByHand(face: AnalysisFace, item: api.WorkItem): boolean {
  if (item.status !== StatusDraft) return false;
  const content = contentOf(item);
  return hasAnalysis(content) && !analysisUnconfirmed(content) && preparedByAnalysis(face, item);
}

/**
 * The decision over an analysis written by hand: under a round of its own, as after an analysis task; a plan review
 * it calls for carries the round on. Answers state decided with the outcome.
 */
async function decideHandWritten(face: AnalysisFace, item: api.WorkItem): Promise<EngineResponse> {
  const round = newAnalysisRoundID();
  try {
    await face.rounds.register(item.id, round);
  } catch (err) {
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  let out;
  try {
    out = await applyDecision(face, item.id, (t) => decideTicket(face, t));
    if (out.kind === 'plan_review') await face.continueRound(item.id, item.project, ModePlanReview, out.round);
  } catch (err) {
    await face.rounds.release(item.id, round);
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  if (out.kind !== 'plan_review') await face.rounds.release(item.id, round);
  return answerState({ state: 'decided', outcome: out.kind, ...(out.kind === 'skipped' ? { detail: out.why } : {}) });
}

/** The answer of an analysis route the closed face no longer takes (W72; Go writeAdmissionErr's DAEMON-410). */
export function closedAnswer(path: string): EngineResponse {
  if (path === '/analysis/enqueue') return answerState({ state: 'failed', detail: shuttingDownText });
  return answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
}
