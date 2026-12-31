import { phoneShell, unsentKinds } from '@polyforge/ui/kit/browser';

export type RefreshParticipant = {
  id: string;
  dirty(): boolean;
};

const participants = new Map<string, RefreshParticipant>();

export function registerRefreshParticipant(p: RefreshParticipant): () => void {
  participants.set(p.id, p);
  return () => {
    if (participants.get(p.id) === p) participants.delete(p.id);
  };
}

function dirtyOf(p: RefreshParticipant): boolean {
  try { return p.dirty(); } catch { return true; }
}
const namedAsIs: readonly string[] = ['插话', '设置', '智能体内容', '技能内容', '待发送的消息', ...unsentKinds];
const labelOf = (id: string) => id.startsWith('workflow-copy') ? '工作流副本有未保存改动' : id.startsWith('workflow-session') ? '工作流会话回复中' : id.startsWith('files') || id === '文件栏' ? '文件栏' : id.startsWith('composer') || id.startsWith('session') || id === '普通会话输入' ? '会话输入' : namedAsIs.includes(id) ? id : '页面内容';

const labelsOf = (rows: readonly RefreshParticipant[]) => [...new Set(rows.map(p => labelOf(p.id)))];

export type RefreshReady = { ok: true } | { ok: false; reason: string; parts: string[] };

let leaving = false;
export function reloadAnyway(reload: () => void) {
  leaving = true;
  reload();
}

// A phone app's page never asks: the app switches hosts by loading the next one here.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', event => {
    if (!leaving && !phoneShell() && [...participants.values()].some(dirtyOf)) event.preventDefault();
  });
}

export async function prepareRefresh(): Promise<RefreshReady> {
  const dirty = [...participants.values()].filter(dirtyOf);
  if (!dirty.length) return { ok: true };
  const parts = labelsOf(dirty);
  return { ok: false, reason: `以下内容影响刷新：${parts.join('、')}，未刷新，请手动刷新。`, parts };
}
