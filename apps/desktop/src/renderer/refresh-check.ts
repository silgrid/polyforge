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
const labelOf = (id: string) => id.startsWith('workflow-copy') ? '工作流副本有未保存改动' : id.startsWith('workflow-session') ? '工作流会话回复中' : id.startsWith('files') || id === '文件栏' ? '文件栏' : id.startsWith('composer') || id.startsWith('session') || id === '普通会话输入' ? '会话输入' : '页面内容';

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
    return { ok: false, reason: `无法保存${[...new Set(failed.map(p => labelOf(p.id)))].join('、')}，未刷新，请手动刷新。` };
  }
  const dirty = [...participants.values()].filter(dirtyOf);
  if (dirty.length) {
    return { ok: false, reason: `以下内容影响刷新：${[...new Set(dirty.map(p => labelOf(p.id)))].join('、')}，未刷新，请手动刷新。` };
  }
  return { ok: true };
}

/** Flushes saveable dirty participants, then blocks if anything still has unsaved changes. */
export function prepareRefresh(): Promise<{ ok: true } | { ok: false; reason: string }> {
  const run = queue.then(runPrepare, runPrepare);
  queue = run.catch(() => {});
  return run;
}
