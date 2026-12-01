// The local host's running terminals before an update (workstation/service station.ts, GET and DELETE
// /api/workstation/terminals). A running terminal keeps the update's maintenance lease busy, so the update would stop
// at maintenance-busy. The page's version popover asks before it calls the bridge; the main process asks the same way
// when it confirms an update, which covers the menu's 「检查本机更新…」 too. The requests carry the local window's own
// login (its partition's cookie, set by signInLocal), no other credential.
import type { AuthRequest } from './remote-auth.ts';

export const TERMINALS_PATH = '/api/workstation/terminals';
const countTimeout = 5_000;
// The host answers once every terminal's processes have ended; a stopping terminal takes up to 3 s.
const closeTimeout = 30_000;

const updateDetail = {
  bundle: '更新期间本机会短暂中断，完成后页面自动刷新并显示结果。',
  image: '会先下载更新并复制当前数据；切换时本机短暂中断，完成后重新打开窗口。',
};

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch { return undefined; }
}

/** How many terminals run on the host, every login's. Throws when the host gives no valid count. */
export async function runningTerminals(request: AuthRequest): Promise<number> {
  const response = await request({ method: 'GET', credentials: 'include', timeout: countTimeout });
  const running = parse(response.body)?.running;
  if (response.status !== 200 || typeof running !== 'number' || !Number.isSafeInteger(running) || running < 0) {
    throw new Error(`The terminal count request answered ${response.status}.`);
  }
  return running;
}

/** Closes every terminal on the host; resolves once they are gone. */
export async function closeTerminals(request: AuthRequest): Promise<void> {
  const response = await request({ method: 'DELETE', credentials: 'include', timeout: closeTimeout });
  if (response.status !== 200 || parse(response.body)?.ok !== true) {
    throw new Error(`The terminal close request answered ${response.status}.`);
  }
}

/** A native confirmation: `message`, `detail`, and the buttons 「取消」 and `confirm`. Resolves whether it was confirmed. */
export type AskUpdate = (prompt: { message: string; detail: string; confirm: string }) => Promise<boolean>;

/**
 * Confirms a local update to `version`. With terminals running the question is the page's: 「有 N 个终端在运行，更新会
 * 关闭它们。」 with 「关闭终端并更新」, and a confirmed update closes them before it goes on. Without, or when the count
 * cannot be read, it is the plain 「更新本机到 X？」; a terminal that does run then makes the host refuse the update,
 * and the outcome says so (local-workstation.ts refusedUpdate). A failed close is left to that refusal too.
 */
export async function confirmLocalUpdate({ version, kind, signal, request, ask, warn }: {
  version: string;
  kind: keyof typeof updateDetail;
  signal: AbortSignal;
  request: AuthRequest;
  ask: AskUpdate;
  warn: (message: string) => void;
}): Promise<boolean> {
  let running = 0;
  try { running = await runningTerminals(request); }
  catch (error) { warn(`Cannot count the local host's terminals: ${(error as Error).message}`); }
  if (signal.aborted) return false;
  if (!running) return ask({ message: `更新本机到 ${version}？`, detail: updateDetail[kind], confirm: '下载并更新' });
  const confirmed = await ask({
    message: `有 ${running} 个终端在运行，更新会关闭它们。`, detail: `更新本机到 ${version}。${updateDetail[kind]}`, confirm: '关闭终端并更新',
  });
  if (!confirmed || signal.aborted) return false;
  try { await closeTerminals(request); }
  catch (error) { warn(`Cannot close the local host's terminals: ${(error as Error).message}`); }
  return !signal.aborted;
}
