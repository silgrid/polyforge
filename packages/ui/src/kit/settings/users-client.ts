// 设置 › AIHub › 用户: the host's /api/settings/users routes (packages/hub/src/users.ts). The shapes are that file's;
// the Bundle ships the service alone, so the two are kept in step by hand and by the tests on each side. An AIHub admin
// lists the AIHub's users, adds one (`pf users create`) and issues a user an AIHub key (`pf api-keys create --user`),
// whose plaintext comes back in that one answer and nowhere else.
import { useCallback, useEffect, useRef, useState } from 'react';
import { hostJson } from '../host-login.ts';
import { object } from '@polyforge/contract';

export type UserKind = 'human' | 'machine';
export type UserRole = 'writer' | 'admin';
/** Who the host's key is on one AIHub (`pf whoami`); only an admin's AIHub offers 用户. */
export type UsersCell = {
  profile: string; builtin?: true; server?: string;
  me?: { id: string; displayName: string; kind: UserKind; admin: boolean };
  /** Why the host could not tell (the AIHub is down, refused the key, too old). */
  issue?: { error: string; code?: string; detail?: string };
};
export type UsersAccess = { cells: UsersCell[] };
export type AihubUser = { id: string; displayName: string; email?: string; kind: UserKind; role: UserRole; keys: number };
export type UserCreate = { profile: string; displayName: string; email?: string; kind: UserKind; role: UserRole };
/** A key just issued: `plain` is its only copy. */
export type IssuedKey = { id: string; name: string; plain: string };

const api = '/api/settings/users';

const text = (value: unknown) => typeof value === 'string' ? value : undefined;
// A refusal is a HostError in the host's words, pf's own under `detail` (the 「详情」 fold).

function userOf(value: unknown): AihubUser | undefined {
  const row = object(value);
  if (!row || typeof row.id !== 'string') return;
  return {
    id: row.id, displayName: text(row.displayName) || row.id, ...(text(row.email) ? { email: text(row.email) } : {}),
    kind: row.kind === 'machine' ? 'machine' : 'human', role: row.role === 'admin' ? 'admin' : 'writer',
    keys: typeof row.keys === 'number' && Number.isSafeInteger(row.keys) && row.keys >= 0 ? row.keys : 0,
  };
}

export async function readAccess(signal?: AbortSignal): Promise<UsersAccess> {
  const body = await hostJson(api, { signal });
  if (!Array.isArray(body.cells)) throw new Error('主机返回了无法识别的 AIHub 列表。');
  return { cells: body.cells.flatMap((raw): UsersCell[] => {
    const cell = object(raw);
    if (!cell || typeof cell.profile !== 'string') return [];
    const me = object(cell.me);
    const issue = object(cell.issue);
    return [{
      profile: cell.profile, ...(cell.builtin === true ? { builtin: true as const } : {}), ...(text(cell.server) ? { server: text(cell.server) } : {}),
      ...(me && typeof me.id === 'string' ? { me: { id: me.id, displayName: text(me.displayName) || me.id,
        kind: me.kind === 'machine' ? 'machine' as const : 'human' as const, admin: me.admin === true } } : {}),
      ...(issue && typeof issue.error === 'string' ? { issue: { error: issue.error, ...(text(issue.code) ? { code: text(issue.code) } : {}),
        ...(text(issue.detail) ? { detail: text(issue.detail) } : {}) } } : {}),
    }];
  }) };
}

export async function readUsers(profile: string, signal?: AbortSignal): Promise<AihubUser[]> {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile })}`, { signal });
  if (!Array.isArray(body.users)) throw new Error('主机返回了无法识别的用户列表。');
  return body.users.flatMap(row => userOf(row) ?? []);
}

const post = (body: unknown) => hostJson(api, { method: 'POST', body });

export type KeyInfo = { id: string; user_id: string; project_id?: string | null; revoked_at?: string | null };
export type Machines = { machines: { id: string; operator_id?: string; stale: boolean }[]; primary_machine_id: string };

export async function listKeys(profile: string, signal: AbortSignal) {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'keys' })}`, { signal });
  if (!Array.isArray(body.keys)) throw new Error('无法读取 API 密钥列表。');
  return body.keys as KeyInfo[];
}

export async function listMachines(profile: string, signal: AbortSignal) {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'machines' })}`, { signal });
  if (!Array.isArray(body.machines)) throw new Error('无法读取主机列表。');
  return body as Machines;
}

export const revokeKey = (profile: string, id: string) => post({ profile, action: 'revoke', id });
export const setPrimary = (profile: string, machine: string) => post({ profile, action: 'primary', machine });

export async function createUser(input: UserCreate): Promise<AihubUser> {
  const user = userOf((await post({ action: 'create', ...input })).user);
  if (!user) throw new Error('主机返回了无法识别的用户。');
  return user;
}

export async function issueKey(profile: string, user: string): Promise<IssuedKey> {
  const key = object((await post({ action: 'key', profile, user })).key);
  if (!key || typeof key.id !== 'string' || typeof key.plain !== 'string' || !key.plain) throw new Error('主机返回了无法识别的密钥。');
  return { id: key.id, name: text(key.name) ?? '', plain: key.plain };
}

/** The input rules AIHub holds a new user to, checked before sending. */
export const displayNameProblem = (value: string) => !value.trim() ? '请填写显示名。' : value.length > 64 ? '显示名最多 64 个字符。'
  : /\p{Cc}/u.test(value) ? '显示名不能含控制字符。' : undefined;
export const emailProblem = (value: string, kind: string) => !value && kind === 'human' ? '人类用户须填写邮箱。'
  : value && (value.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(value)) ? '邮箱格式无效。' : undefined;

/**
 * Who the host's key is on each AIHub, read while `active` (设置 open on a connected host): the navigation lists 用户
 * once one says admin. undefined until the first read; `refresh` reads again.
 */
export function useUsersAccess(scope: string | undefined, active: boolean) {
  const [read, setRead] = useState<{ scope?: string; loading: boolean; data?: UsersAccess; error?: string }>({ loading: false });
  const abort = useRef<AbortController>(undefined);
  const load = useCallback(() => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setRead(previous => ({ ...previous.scope === scope ? previous : {}, scope, loading: true, error: undefined }));
    readAccess(controller.signal).then(data => { if (!controller.signal.aborted) setRead({ scope, loading: false, data }); },
      failure => { if (!controller.signal.aborted) setRead(previous => ({ ...previous, loading: false, error: failure instanceof Error ? failure.message : String(failure) })); });
  }, [scope]);
  useEffect(() => {
    if (!active || !scope) return;
    load();
    return () => abort.current?.abort();
  }, [active, scope, load]);
  const current = read.scope === scope ? read : { loading: false };
  return { ...current, refresh: load };
}
export type UsersAccessRead = ReturnType<typeof useUsersAccess>;
