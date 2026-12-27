import { phoneShell, unsentKinds } from '@polyforge/ui/kit/browser';

/** A part of the page that must be saved or done before a host-page refresh can safely reload it. */
export type RefreshParticipant = {
  id: string;
  dirty(): boolean;
};

const participants = new Map<string, RefreshParticipant>();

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
const labelOf = (id: string) => id.startsWith('workflow-copy') ? '工作流副本有未保存改动' : id.startsWith('workflow-session') ? '工作流会话回复中' : id.startsWith('files') || id === '文件栏' ? '文件栏' : id.startsWith('composer') || id.startsWith('session') || id === '普通会话输入' ? '会话输入' : id === '插话' || unsentKinds.some(kind => kind === id) ? id : '页面内容';

const labelsOf = (rows: readonly RefreshParticipant[]) => [...new Set(rows.map(p => labelOf(p.id)))];

/** `parts`: what a refresh now would lose or cut off, as the page names it. */
export type RefreshReady = { ok: true } | { ok: false; reason: string; parts: string[] };

let leaving = false;
/** Reloads the page without asking: the user was just told what it loses. */
export function reloadAnyway() {
  leaving = true;
  location.reload();
}

// Reload, close or another address asks first while anything of the page would be lost. A phone app's page never asks:
// the app switches hosts by loading the next one here, and a page that stayed would leave the app on the other host.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', event => {
    if (!leaving && !phoneShell() && [...participants.values()].some(dirtyOf)) event.preventDefault();
  });
}

/** Blocks a refresh while anything has unsaved changes, and names it. */
export async function prepareRefresh(): Promise<RefreshReady> {
  const dirty = [...participants.values()].filter(dirtyOf);
  if (!dirty.length) return { ok: true };
  const parts = labelsOf(dirty);
  return { ok: false, reason: `以下内容影响刷新：${parts.join('、')}，未刷新，请手动刷新。`, parts };
}
