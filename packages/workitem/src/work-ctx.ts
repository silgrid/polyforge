import { AsyncLocalStorage } from 'node:async_hooks';
import { type LocalCardFacts, type PrepAction } from '@polyforge/contract';
import { PfRefusal, readFailure, type api, type CommentInput, type ReadFailure } from '@polyforge/contract/host';
import { failure } from '@polyforge/kernel';
import { cellOutOfScope, cellsOf, isProfile, isProject, scopePairs, scopeUnavailable, type Cell, type WorkspaceScope } from '@polyforge/workspace';
import { type LaneSummary } from './card-facts.ts';
import { isProjectDeleted } from './deleted-project.ts';
import { refused, type Data, type ReadAt, type WorkReads } from './service.ts';
import { decoded, declined, workRow, type Run, type Target, type Verify, type WorkRow } from './work-rows.ts';

export type CreateInput = { project: string; goal: string; bundle?: string; content: string };
export type PrepInput = { wi: string; action: PrepAction; approve?: boolean; onReady?(): void; onClosed?(project: string): void };
export type OverrideInput = {
  wi: string; step: string; models: string; clearModels: boolean;
  skip: boolean; unskip: boolean; param: string; clearParam: string; by: string;
};

export interface WorkSource extends WorkReads {
  localCards?(at: ReadAt): Promise<LocalCardFacts> | LocalCardFacts;
  listLanes?(): Promise<readonly LaneSummary[]> | readonly LaneSummary[];
  tasks(at: ReadAt): Promise<unknown>;
  task(at: ReadAt, id: string): Promise<unknown>;
  notes(at: ReadAt, ref: string): Promise<unknown>;
  override(at: ReadAt, input: OverrideInput): Promise<unknown>;
  create(at: ReadAt, input: CreateInput): Promise<unknown>;
  prep(at: ReadAt, input: PrepInput): Promise<unknown>;
  comment(at: ReadAt, wi: string, input: CommentInput): Promise<api.ThreadComment | PfRefusal>;
  transcript(at: ReadAt, input: { wi: string; step: string; round: bigint; spawn: bigint; after: bigint; limit: number; maxChars: number }): Promise<unknown>;
}

export type WorkInput = { verify: Verify } & (
  | { kind: 'work-items' | 'tasks' | 'cards' | 'watch' | 'override' | 'transcript'; query: URLSearchParams; id?: string }
  | { kind: 'work-items' | 'override' | 'prep'; body: Data }
  | { kind: 'comments'; id: string; body: Data }
);

export const readTimeout = 10_000;
export const listTimeout = 65_000;
export const jobsShare = 5_000;
export const pairConcurrency = 4;

export type Found = { item: WorkRow; value: Data; foreign?: never; deleted?: never; unavailable?: never; failure?: never }
  | { foreign: true; item?: never; value?: never; deleted?: never; unavailable?: never; failure?: never }
  | { deleted: true; item?: never; value?: never; foreign?: never; unavailable?: never; failure?: never }
  | { unavailable: true; failure: ReadFailure; item?: never; value?: never; foreign?: never; deleted?: never }
  | { item?: never; value?: never; foreign?: never; deleted?: never; unavailable?: never; failure?: never };

export type WorkCtx = {
  source: WorkSource;
  scope: WorkspaceScope;
  listTimeoutMs: number;
  jobsShareMs: number;
  cwd: string;
  hasCell?: (profile: string) => Promise<boolean>;
  overriding: Set<string>;
  creating: Set<string>;
  reading: AsyncLocalStorage<AbortSignal>;
  at(target: Target, timeoutMs?: number): ReadAt;
  watch(target: Target, wi: string): Promise<unknown>;
  sharedStatus(key: string, read: () => Promise<Run>): Promise<Run>;
  sharedCards(key: string, read: () => Promise<Data>): Promise<Data>;
};

export function shared<T>(reading: AsyncLocalStorage<AbortSignal>, jobsShareMs: number) {
  const reads = new Map<string, { at: number; read: Promise<T>; signal: AbortSignal | undefined }>();
  return async (key: string, read: () => Promise<T>): Promise<T> => {
    const mine = reading.getStore();
    for (;;) {
      const now = performance.now();
      let entry = reads.get(key);
      if (!entry || now - entry.at >= jobsShareMs) {
        const started = { at: now, read: read(), signal: mine };
        const drop = () => { if (reads.get(key) === started) reads.delete(key); };
        started.read.then(drop, drop);
        reads.set(key, entry = started);
      }
      try { return await entry.read; }
      catch (error) {
        if (mine?.aborted || entry.signal === mine || !entry.signal?.aborted) throw error;
      }
    }
  };
}

export async function findWork(ctx: WorkCtx, cell: Cell, ref: string, verify: Verify, events?: boolean): Promise<Found> {
  const { source, at } = ctx;
  const result = await source.show(at(cell), ref, events);
  verify();
  if (isProjectDeleted(result)) return { deleted: true };
  if (declined(result) && result.code === 'CORE-404') return {};
  const value = decoded(result);
  const unreadable = (shape: string) => ({ unavailable: true as const,
    failure: readFailure(cell.profile, '读取工单', 'file show', cell, readTimeout, result, shape) });
  if (!value || (value.id !== ref && value.slug !== ref)) return unreadable('此工单的记录（id 或 slug）');
  const project = value.project;
  if (!isProject(project) || !cell.projects.includes(project)) return { foreign: true };
  const item = workRow(value, { profile: cell.profile, project });
  if (!item) return unreadable('可读的工单记录（id、slug 与 status）');
  return { item, value };
}

export async function cellFor(ctx: WorkCtx, profile: unknown, workspace: string | undefined, verify: Verify): Promise<Cell> {
  const { scope } = ctx;
  if (!isProfile(profile)) throw refused(400, 'AIHub 名称无效。');
  const pairs = await scopePairs(scope, workspace);
  verify();
  if (!pairs) throw failure(503, scopeUnavailable);
  const cell = cellsOf(pairs).find(candidate => candidate.profile === profile);
  if (!cell) throw failure(403, cellOutOfScope);
  return cell;
}
