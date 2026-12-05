// The page's update of its own host where the desktop bridge does not run it (a remote host in the Mac app, any browser):
// the host's route POST/GET /api/host/update (workstation/service/host-update.ts). The host's Bundle bootstrap does the
// update and restarts the host service on the way; the page follows it, waits for the service to answer again, and
// reloads on the new version, which then shows its outcome once (takeHostUpdateNotice). One update per page: the version
// popovers (the rail's brand, 设置 → 主机) and the status strip (LocalUpdateStatus.tsx) share this store.
import { useSyncExternalStore } from 'react';
import { rollbackReason, updateRefusal } from '../shared/bundle-update-reasons.ts';
import type { LocalUpdatePhase } from '../shared/local-workstation-bridge.ts';
import { HostError, hostJson } from './host-login.ts';

export const hostUpdatePath = '/api/host/update';
const noticeKey = 'polyforge.hostUpdateNotice';
const pollMs = 1000;
// The bootstrap's own bound is 8 minutes (download, drain, stop, start); the page waits a little longer.
const timeoutMs = 10 * 60_000;
const recovery = '主机更新结果无法确认，可能仍在恢复。请稍后刷新页面；仍无法使用时，在主机上重启主机容器。';

export type HostUpdateStep = 'starting' | 'downloading' | 'switching' | 'restarting' | 'reloading';
export type HostUpdate =
  | { state: 'idle' }
  /** Terminals run: the user is asked before the update closes them. */
  | { state: 'confirm'; version: string; terminals: number }
  | { state: 'running'; version: string; step: HostUpdateStep }
  | { state: 'failed'; message: string };

const stepText: Record<HostUpdateStep, (version: string) => string> = {
  starting: version => `正在开始更新主机到 ${version}…`,
  downloading: version => `正在下载并验证 ${version}…`,
  switching: version => `正在切换到 ${version}，主机服务会短暂中断…`,
  restarting: () => '正在等待主机服务重启…',
  reloading: () => '正在刷新主机界面…',
};
/** The strip's steps, as a local update's (checking, downloading, switching, reloading). */
const stripStep: Record<HostUpdateStep, LocalUpdatePhase['step']> = {
  starting: 'checking', downloading: 'downloading', switching: 'switching', restarting: 'switching', reloading: 'reloading',
};

let current: HostUpdate = { state: 'idle' };
const listeners = new Set<() => void>();
/** The update this page follows; a newer follow or a reset ends an older one. */
let following: symbol | undefined;

function set(next: HostUpdate) {
  current = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useHostUpdate(): HostUpdate {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The running update's line, e.g. 「正在下载并验证 0.3.0-dev.24…」. */
export function hostUpdateText(update: Extract<HostUpdate, { state: 'running' }>): string {
  return stepText[update.step](update.version);
}

/** The running update as the status strip shows a local one. */
export function hostUpdatePhase(update: Extract<HostUpdate, { state: 'running' }>): LocalUpdatePhase {
  return { step: stripStep[update.step], text: hostUpdateText(update) };
}

type Status =
  | { phase: 'idle' }
  | { phase: 'running'; id: string; version: string; step: 'downloading' | 'switching' }
  | { phase: 'done'; id: string; version: string; result: { status: string; version: string | null; reason?: string } };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The host's answer, or undefined for anything else (a proxy's error page, a station not ready). */
function readStatus(value: unknown): Status | undefined {
  const row = object(value);
  if (row?.phase === 'idle') return { phase: 'idle' };
  if (typeof row?.id !== 'string' || typeof row.version !== 'string') return;
  if (row.phase === 'running' && (row.step === 'downloading' || row.step === 'switching')) {
    return { phase: 'running', id: row.id, version: row.version, step: row.step };
  }
  const result = object(row.result);
  if (row.phase === 'done' && typeof result?.status === 'string' && (result.version === null || typeof result.version === 'string') &&
      (result.reason === undefined || typeof result.reason === 'string')) {
    return { phase: 'done', id: row.id, version: row.version,
      result: { status: result.status, version: result.version, ...(result.reason !== undefined && { reason: result.reason }) } };
  }
}

const get = (timeoutMs: number) => hostJson(hostUpdatePath, { timeoutMs });

/** Reads the host's update when a popover opens: follows one that runs (another window may have started it). A failed read changes nothing. */
export async function probeHostUpdate(): Promise<void> {
  // Read again after each wait: a start may have begun meanwhile.
  const busy = () => current.state === 'running' || current.state === 'confirm';
  if (busy()) return;
  let body: Record<string, unknown>;
  try { body = await get(10_000); }
  catch { return; }
  if (busy()) return;
  const status = readStatus(body);
  if (status?.phase === 'running') {
    set({ state: 'running', version: status.version, step: status.step });
    void follow(status.version, status.id);
  }
}

/**
 * Starts an update to `version`. With terminals running the host asks first (state `confirm`); `closeTerminals` is the
 * user's yes, and the host closes them before the update starts.
 */
export async function startHostUpdate(version: string, closeTerminals = false): Promise<void> {
  if (current.state === 'running') return;
  set({ state: 'running', version, step: 'starting' });
  // Started, the host answers 202 with the update's status; a refusal's body may carry the update that runs or the terminals.
  let body: Record<string, unknown>;
  let refusal: HostError | undefined;
  try { body = await hostJson(hostUpdatePath, { method: 'POST', body: closeTerminals ? { version, closeTerminals } : { version } }); }
  catch (error) {
    if (!(error instanceof HostError)) throw error;
    refusal = error;
    body = error.body;
  }
  const status = readStatus(refusal ? object(body.update) : body);
  if (status && status.phase !== 'idle' && (!refusal || (refusal.status === 409 && status.phase === 'running'))) {
    // Started, or another window's update runs: follow it.
    if (status.phase === 'done') return finish(status.result, status.version);
    set({ state: 'running', version: status.version, step: status.step });
    return follow(status.version, status.id);
  }
  const { terminals } = body;
  if (refusal?.status === 409 && typeof terminals === 'number' && Number.isSafeInteger(terminals) && terminals > 0) {
    return set({ state: 'confirm', version, terminals });
  }
  // The host's English words (a request it cannot read) give way to the status; no answer is an unknown outcome.
  const said = refusal && /\p{Script=Han}/u.test(refusal.message) ? refusal.message : undefined;
  set({ state: 'failed', message: said ?? `主机没有开始更新（HTTP ${refusal?.status ?? 202}）。` });
}

/** The user confirmed closing the running terminals. */
export function confirmHostUpdate(): void {
  if (current.state === 'confirm') void startHostUpdate(current.version, true);
}

/** Leaves the question without updating (取消, or the popover closing). A failure stays until the next update. */
export function cancelHostUpdate(): void {
  if (current.state === 'confirm') set({ state: 'idle' });
}

/** Polls the update `id` until it ends, through the service's restart. */
async function follow(version: string, id: string): Promise<void> {
  const token = Symbol('host update');
  following = token;
  const deadline = Date.now() + timeoutMs;
  while (following === token) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    if (following !== token) return;
    if (Date.now() > deadline) {
      following = undefined;
      return set({ state: 'failed', message: `主机更新 ${timeoutMs / 60_000} 分钟后仍未结束。${recovery}` });
    }
    let body: Record<string, unknown> | undefined;
    let lost = false;
    try { body = await get(5_000); }
    catch (error) { lost = error instanceof HostError && error.status === 401; /* else the service restarts */ }
    if (following !== token) return;
    if (lost) {
      // The restarted service no longer knows this login: the reloaded page signs in again its usual way.
      following = undefined;
      return reloadWith({ message: '主机服务已重启，请登录后在「检查更新」中确认版本。' });
    }
    const status = readStatus(body);
    if (!status) {
      set({ state: 'running', version, step: 'restarting' });
      continue;
    }
    if (status.phase === 'running' && status.id === id) {
      set({ state: 'running', version, step: status.step });
      continue;
    }
    following = undefined;
    if (status.phase === 'done' && status.id === id) return finish(status.result, version);
    return set({ state: 'failed', message: '无法确认主机更新的结果，请重新检查更新。' });
  }
}

function finish(result: Extract<Status, { phase: 'done' }>['result'], version: string): void {
  switch (result.status) {
    case 'upgraded': return reloadWith({ message: `主机已更新到 ${result.version ?? version}。` });
    // The service restarted on the version before: its page reloads too.
    // The built-in AIHub's data as the cause (its snapshot's check or restore) says what became of it.
    case 'rolled-back': return reloadWith({ message: `主机更新失败，已恢复更新前的版本。${rollbackReason(result.reason) ?? ''}`, error: true });
    case 'unchanged':
      return set({ state: 'failed', message: result.reason === 'version-not-newer' ? '主机已是最新版本。'
        : updateRefusal(result.reason, '主机') ?? '主机未更新，请稍后重试。' });
    case 'recovery-required': return set({ state: 'failed', message: recovery });
    default: return set({ state: 'failed', message: result.reason && result.reason !== 'runner-lost'
      ? `主机更新没有完成（${result.reason}），请重新检查更新。` : '主机更新没有完成，请重新检查更新。' });
  }
}

type Notice = { message: string; error?: boolean };

function reloadWith(notice: Notice): void {
  set({ state: 'running', version: '', step: 'reloading' });
  try { sessionStorage.setItem(noticeKey, JSON.stringify(notice)); } catch { /* The page reloads without it. */ }
  location.reload();
}

/** The outcome of the host update that reloaded this page, once. */
export function takeHostUpdateNotice(): Notice | undefined {
  try {
    const raw = sessionStorage.getItem(noticeKey);
    if (raw === null) return;
    sessionStorage.removeItem(noticeKey);
    const value = object(JSON.parse(raw));
    if (typeof value?.message === 'string' && value.message) return { message: value.message, error: value.error === true };
  } catch { /* No notice. */ }
}
