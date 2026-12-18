/** A part of the page that must be saved before a host-page refresh can safely reload it. */
export type RefreshParticipant = {
  id: string;
  dirty(): boolean;
  flush?(): Promise<boolean>;
};

const participants = new Map<string, RefreshParticipant>();
let queue: Promise<unknown> = Promise.resolve();

/** Registers a participant; repeated ids share one slot and the returned unregister is idempotent. */
export function registerRefreshParticipant(p: RefreshParticipant): () => void {
  participants.set(p.id, p);
  return () => {
    if (participants.get(p.id) === p) participants.delete(p.id);
  };
}

function dirtyOf(p: RefreshParticipant): boolean {
  try { return p.dirty(); } catch { return true; }
}

async function runPrepare(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const attempted = new Map<string, RefreshParticipant>();
  const failures: RefreshParticipant[] = [];
  for (;;) {
    const next = [...participants.values()].find(p => p.flush && dirtyOf(p) && attempted.get(p.id) !== p);
    if (!next) break;
    attempted.set(next.id, next);
    let saved = false;
    try { saved = await next.flush!(); } catch { saved = false; }
    if (participants.get(next.id) !== next) continue;
    if (!saved) failures.push(next);
  }
  const failed = failures.filter(p => participants.get(p.id) === p);
  if (failed.length) {
    return { ok: false, reason: `无法保存${failed.map(p => `「${p.id}」`).join('')}的内容，未刷新，请手动刷新。` };
  }
  const dirty = [...participants.values()].filter(dirtyOf);
  if (dirty.length) {
    return { ok: false, reason: `以下内容有未保存的改动：${dirty.map(p => p.id).join('、')}；未刷新，请手动刷新。` };
  }
  return { ok: true };
}

/** Flushes saveable dirty participants, then blocks if anything still has unsaved changes. */
export function prepareRefresh(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const run = queue.then(runPrepare, runPrepare);
  queue = run.catch(() => {});
  return run;
}
