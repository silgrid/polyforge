// modelwait.ts — the built-in handler stall-local: a work item this host parked because no candidate model of its
// step was usable is resumed by itself once the model may be back. Each such park waits one rung of the ladder
// (params.backoff, default 5m,10m,20m,40m,60m; the last rung repeats, without a bound on the count); when the wait is
// over and a job on the step's model is still rate-limited somewhere (the alert's own predicate over the AIHub live
// view), it waits the next rung instead. Otherwise the resume is the one `pf resume` makes: resume-parked to ready
// with this host's operator key, then this host's own claim (the capsule and its seal are here), its note counting
// the automatic resumes.
//
// Only this host's parks: the AIHub's parked work items whose capsule here says the step had no usable model and whose
// seal, when it has one, names this machine. The count and the next time are kept in <data-dir>/schedules/
// model-wait.json, so a restart neither restarts the count nor shortens a wait; an entry goes once its work item has
// not been seen parked for a day.
//
// Reach: the scheduler only; a step or task agent reaches no part of it.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { modelSubject, modelUnavailable } from '@polyforge/pf-core/alerts';
import { ExecutionJSON } from '@polyforge/pf-core/capsule';
import type { api } from '@polyforge/pf-core/contract';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import * as harness from '@polyforge/pf-core/harness';
import { parseDuration } from '@polyforge/pf-core/workflow';
import { NoUsableModelBlockPrefix } from '@polyforge/pf-engine/driver/state';
import { pathName } from '@polyforge/pf-engine/runtime/core';
import { readExecutionFile } from '../jobs/watchsnap.ts';
import type { BuiltinRun } from './landingbatches.ts';

/** The handler's name (a Bundle schedule's run.builtin). */
export const BuiltinStallLocal = 'stall-local';
/** The waits before each automatic resume when the schedule's params name none. */
export const DefaultBackoff = '5m,10m,20m,40m,60m';
export const ModelWaitFile = join('schedules', 'model-wait.json');
/** An entry whose work item was not seen parked for this long is dropped. */
export const ModelWaitForgetMs = 24 * 3600_000;

const pageLimit = 200;

/** The AIHub calls a look makes (the Cell's own client). */
export interface ModelWaitHub {
  listWorkItemSummariesRaw(f: { project?: string; status?: string; limit?: number; after?: string }): Promise<Buffer | null>;
  getWorkItem(idOrSlug: string): Promise<api.WorkItem>;
  fleetLive(q: { project?: string }): Promise<api.FleetLive>;
  resumeParkedWorkItem(idOrSlug: string, req: api.ResumeParkedRequest): Promise<Buffer | null>;
}

export interface ModelWaitDeps {
  hub: ModelWaitHub;
  dataDir: string;
  machineID(): string;
  projects(): string[];
  workspaceFor(project: string): string;
  /** this host's claim of a work item resumed to ready (the queue `pf resume` falls back to) */
  enqueue(wi: string): Promise<void>;
  log(line: string): void;
  now?(): number;
}

/** One work item's wait: the automatic resumes so far, the rung of the next wait, when it is due (0 = not waiting). */
interface Entry {
  n: number;
  rung: number;
  due: number;
  seen: number;
}

interface Store {
  version: 1;
  items: Record<string, Entry>;
}

/** ladder: the waits params.backoff names, in ms (the default when it names none or one malformed). */
export function ladder(text: string | undefined): number[] {
  const parts = (text ?? '').split(',').map((x) => parseDuration(x.trim()));
  if (parts.length === 0 || parts.some((x) => x === null)) return ladder(DefaultBackoff);
  return parts as number[];
}

/** subjectOf: the step's model as the alert names it ("" when the candidate does not parse). */
function subjectOf(candidate: string): string {
  if (candidate === '') return modelSubject({ harness: harness.Pi } as api.MachineLiveJob);
  try {
    const c = harness.parseCandidate(candidate);
    return modelSubject({ harness: c.harness, model: c.model } as api.MachineLiveJob);
  } catch {
    return '';
  }
}

/** stallLocal: the handler (global: one run looks at every project this Cell serves). */
export function stallLocal(d: ModelWaitDeps): (run: BuiltinRun) => Promise<void> {
  const now = d.now ?? Date.now;
  const path = join(d.dataDir, ModelWaitFile);
  return async (run) => {
    const waits = ladder(run.params['backoff']);
    const store = await load(path);
    const before = JSON.stringify(store);
    const t = now();
    const self = d.machineID();
    let limited: Set<string> | null = null;
    for (const project of d.projects()) {
      let ws: string;
      try {
        ws = d.workspaceFor(project);
      } catch {
        continue;
      }
      for (const row of await parked(d.hub, project)) {
        const ex = await readExecutionFile(join(ws, 'capsules', pathName(row.slug, row.id), ExecutionJSON));
        if (ex === null || ex.workflow_status !== 'blocked' || !(ex.blocked_reason ?? '').startsWith(NoUsableModelBlockPrefix)) continue;
        let e = store.items[row.id];
        if (e === undefined) e = store.items[row.id] = { n: 0, rung: 0, due: 0, seen: t };
        e.seen = t;
        if (e.due === 0) e.due = t + waits[Math.min(e.rung, waits.length - 1)]!;
        if (t < e.due) continue;
        const wi = await d.hub.getWorkItem(row.id);
        const seal = wi.attrs?.['parked_seal'];
        const sealMachine = seal !== null && typeof seal === 'object' && !Array.isArray(seal) ? (seal as Record<string, unknown>)['machine'] : undefined;
        if (typeof sealMachine === 'string' && sealMachine !== '' && sealMachine !== self) {
          delete store.items[row.id];
          continue;
        }
        const subject = subjectOf(ex.steps?.[ex.current_step ?? '']?.candidate ?? '');
        limited ??= await rateLimited(d.hub);
        e.rung++;
        if (subject !== '' && limited.has(subject)) {
          e.due = t + waits[Math.min(e.rung, waits.length - 1)]!;
          d.log(`daemon: stall-local: ${row.slug || row.id} waits on: ${subject} is still rate-limited`);
          continue;
        }
        const note = `自动续跑：模型不可用，第 ${e.n + 1} 次`;
        try {
          await d.hub.resumeParkedWorkItem(row.id, { to: 'ready', note });
        } catch (err) {
          const pe = asPfError(err);
          if (pe?.code === ERROR_CODES.ErrCoreConflict || pe?.code === ERROR_CODES.ErrCoreGone) {
            delete store.items[row.id];
            continue;
          }
          e.due = t + waits[Math.min(e.rung, waits.length - 1)]!;
          d.log(`daemon: stall-local: ${row.slug || row.id} could not be resumed: ${errorText(err)}`);
          continue;
        }
        e.n++;
        e.due = 0;
        d.log(`daemon: stall-local: ${row.slug || row.id} resumed (${note})`);
        await d.enqueue(row.id).catch((err) => d.log(`daemon: stall-local: ${row.slug || row.id} is ready again but this host could not queue it: ${errorText(err)}`));
      }
    }
    for (const [id, e] of Object.entries(store.items)) if (t - e.seen > ModelWaitForgetMs) delete store.items[id];
    if (JSON.stringify(store) !== before) {
      await mkdir(join(d.dataDir, 'schedules'), { recursive: true });
      await writeAsync(path, Buffer.from(JSON.stringify(store) + '\n'), 0o644);
    }
  };
}

async function load(path: string): Promise<Store> {
  try {
    const v = JSON.parse(await readFile(path, 'utf8')) as Store;
    if (v !== null && typeof v === 'object' && v.version === 1 && v.items !== null && typeof v.items === 'object') return v;
  } catch {
    // absent or torn: start empty (a wait restarts, never shortens below its first rung)
  }
  return { version: 1, items: {} };
}

/** rateLimited: the models some fresh job is rate-limited on, per the AIHub live view. */
async function rateLimited(hub: ModelWaitHub): Promise<Set<string>> {
  const out = new Set<string>();
  for (const m of (await hub.fleetLive({})).machines ?? []) {
    if (m.stale) continue;
    for (const j of m.jobs ?? []) if (modelUnavailable(j)) out.add(modelSubject(j));
  }
  return out;
}

async function parked(hub: ModelWaitHub, project: string): Promise<{ id: string; slug: string }[]> {
  const rows: { id: string; slug: string }[] = [];
  let after = '';
  for (;;) {
    const raw = await hub.listWorkItemSummariesRaw({ project, status: 'parked', limit: pageLimit, ...(after !== '' ? { after } : {}) });
    const page = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as { items?: { id: string; slug: string }[] | null; next_cursor?: string };
    rows.push(...(page.items ?? []));
    after = page.next_cursor ?? '';
    if (after === '') return rows;
  }
}
