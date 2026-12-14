// 设置 › AIHub › 用户: the host's /api/settings/users routes (packages/hub/src/users.ts). The shapes are that file's;
// the Bundle ships the service alone, so the two are kept in step by hand and by the tests on each side. An AIHub admin
// lists the AIHub's users, adds one and issues a user an AIHub key,
// whose plaintext comes back in that one answer and nowhere else.
import { hostJson } from '../host-login.ts';
import { useScopedRead } from '../after-outage.ts';
import { object } from '@polyforge/contract';

export type UserKind = 'human' | 'machine';
export type UserRole = 'writer' | 'admin';
/** Only an admin's AIHub offers 用户. */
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

// A refusal is a HostError in the host's words, pf's own under `detail` (the 「详情」 fold).

function userOf(value: unknown): AihubUser {
  const row = object(value) ?? {};
  return {
    id: row.id as string, displayName: (row.displayName as string) || (row.id as string),
    ...(row.email ? { email: row.email as string } : {}),
    kind: row.kind === 'machine' ? 'machine' : 'human', role: row.role === 'admin' ? 'admin' : 'writer',
    keys: typeof row.keys === 'number' && Number.isSafeInteger(row.keys) && row.keys >= 0 ? row.keys : 0,
  };
}

export async function readAccess(signal?: AbortSignal): Promise<UsersAccess> {
  const body = await hostJson(api, { signal });
  return { cells: (body.cells as UsersCell[]).map((raw): UsersCell => {
    const cell = object(raw) ?? {};
    const me = object(cell.me);
    const issue = object(cell.issue);
    return {
      profile: cell.profile as string, ...(cell.builtin === true ? { builtin: true as const } : {}),
      ...(cell.server ? { server: cell.server as string } : {}),
      ...(me && me.id ? { me: { id: me.id as string, displayName: (me.displayName as string) || (me.id as string),
        kind: me.kind === 'machine' ? 'machine' as const : 'human' as const, admin: me.admin === true } } : {}),
      ...(issue && issue.error ? { issue: { error: issue.error as string, ...(issue.code ? { code: issue.code as string } : {}),
        ...(issue.detail ? { detail: issue.detail as string } : {}) } } : {}),
    };
  }) };
}

export async function readUsers(profile: string, signal?: AbortSignal): Promise<AihubUser[]> {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile })}`, { signal });
  return (body.users as unknown[]).map(userOf);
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
  return userOf((await post({ action: 'create', ...input })).user);
}

export async function issueKey(profile: string, user: string): Promise<IssuedKey> {
  const key = object((await post({ action: 'key', profile, user })).key) ?? {};
  return { id: key.id as string, name: (key.name as string) ?? '', plain: key.plain as string };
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
  const { current, loading, refresh } = useScopedRead(scope, active, readAccess,
    failure => failure instanceof Error ? failure.message : String(failure));
  return { data: current?.data, loading, error: current?.failure, refresh };
}
export type UsersAccessRead = ReturnType<typeof useUsersAccess>;
