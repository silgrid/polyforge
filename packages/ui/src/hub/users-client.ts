// 设置 › AIHub › 用户: the host's /api/settings/users routes (packages/hub/src/users.ts); the shapes and input rules
// are @polyforge/contract's (packages/contract/src/users.ts). An AIHub admin lists the AIHub's users, adds one and
// issues a user an AIHub key, whose plaintext comes back in that one answer and nowhere else.
import { hostJson } from '../kit/host-login.ts';
import { useScopedRead } from '../kit/after-outage.ts';
import { displayNameIssue, userEmailRequired, validUserEmail } from '@polyforge/contract';
import type { AihubUser, IssuedKey, UserCreate, UsersAccess, UsersCell } from '@polyforge/contract';
import type { UsersAccessRead } from '../kit/settings/types.ts';

const api = '/api/settings/users';

// A refusal is a HostError in the host's words, pf's own under `detail` (the 「详情」 fold).

export async function readAccess(signal?: AbortSignal): Promise<UsersAccess> {
  const body = await hostJson(api, { signal });
  return { cells: body.cells as UsersCell[] };
}

export async function readUsers(profile: string, signal?: AbortSignal): Promise<AihubUser[]> {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile })}`, { signal });
  return body.users as AihubUser[];
}

const post = (body: unknown) => hostJson(api, { method: 'POST', body });

export type KeyInfo = { id: string; user_id: string; project_id?: string | null; revoked_at?: string | null };
export type Machines = {
  machines: { id: string; operator_id?: string; stale: boolean }[]; primary_machine_id: string;
  current?: { id: string; hostname: string };
};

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
  return (await post({ action: 'create', ...input })).user as AihubUser;
}

export async function issueKey(profile: string, user: string): Promise<IssuedKey> {
  return (await post({ action: 'key', profile, user })).key as IssuedKey;
}

/** The input rules AIHub holds a new user to, checked before sending. */
export const displayNameProblem = (value: string) => {
  const issue = displayNameIssue(value);
  return issue === 'blank' ? '请填写显示名。' : issue === 'long' ? '显示名最多 64 个字符。'
    : issue === 'control' ? '显示名不能含控制字符。' : undefined;
};
export const emailProblem = (value: string, kind: string) => userEmailRequired(kind, value) ? '人类用户须填写邮箱。'
  : value && !validUserEmail(value) ? '邮箱格式无效。' : undefined;

/**
 * Who the host's key is on each AIHub, read while `active` (设置 open on a connected host): the navigation lists 用户
 * once one says admin (UsersAccessRead, settings' types.ts). undefined until the first read; `refresh` reads again.
 */
export function useUsersAccess(scope: string | undefined, active: boolean): UsersAccessRead {
  const { current, loading, refresh } = useScopedRead(scope, active, readAccess,
    failure => failure instanceof Error ? failure.message : String(failure));
  return { data: current?.data, loading, error: current?.failure, refresh };
}
