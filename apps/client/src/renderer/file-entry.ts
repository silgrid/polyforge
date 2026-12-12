// The file tree's row menu against the host's /api/sessions/<id>/file-entry (workstation/service/files.ts
// sessionFileEntry): create a file or a folder, rename one in its folder, delete one (a folder with all inside it).
import { errorText } from '../../../../packages/contract/src/index.ts';
import { fetchWithLogin } from './host-login.ts';

export type EntryKind = 'file' | 'directory';
export type EntryChange =
  | { op: 'create'; parent: string; name: string; kind: EntryKind }
  | { op: 'rename'; path: string; name: string }
  | { op: 'delete'; path: string };

/** The folder a path sits in ('' for the session directory). */
export const parentPath = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
export const childPath = (parent: string, name: string) => parent ? `${parent}/${name}` : name;
/** Whether `path` is `root` or lies below it. */
export const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** Why the host refused, in the page's language: its conflict and read-only answers are already Chinese. */
function refusal(status: number, error: string | undefined): string {
  const own = error && /[一-鿿]/.test(error) ? error : undefined;
  if (status === 401) return '主机登录已失效，请重新登录。';
  if (status === 404) return '文件或文件夹已不存在，请刷新文件。';
  if (own) return own;
  if (status === 400) return '名称或路径无效。';
  if (status === 403) return '主机没有权限修改这个位置。';
  return `文件操作失败（HTTP ${status}）。`;
}

/** Sends one change; resolves to the entry as it now is, or throws with the reason to show. */
export async function changeFileEntry(sessionId: string, change: EntryChange): Promise<{ path: string; kind: EntryKind }> {
  const route = `/api/sessions/${encodeURIComponent(sessionId)}/file-entry`;
  let response: Response;
  try {
    response = change.op === 'delete'
      ? await fetchWithLogin(`${route}?${new URLSearchParams({ path: change.path })}`, {
        method: 'DELETE', credentials: 'same-origin', redirect: 'error', timeoutMs: 60_000 })
      : await fetchWithLogin(route, {
        method: change.op === 'create' ? 'POST' : 'PATCH', credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(change.op === 'create' ? { parent: change.parent, name: change.name, kind: change.kind }
          : { path: change.path, name: change.name }),
      });
  } catch (error) {
    throw new Error(`无法连接主机：${errorText(error)}`);
  }
  const body: Record<string, unknown> = await response.json().then(value => value && typeof value === 'object' ? value : {}, () => ({}));
  if (!response.ok) throw new Error(refusal(response.status, typeof body.error === 'string' ? body.error : undefined));
  if (typeof body.path !== 'string' || (body.kind !== 'file' && body.kind !== 'directory')) throw new Error('主机未确认操作结果，请刷新文件核对。');
  return { path: body.path, kind: body.kind };
}
