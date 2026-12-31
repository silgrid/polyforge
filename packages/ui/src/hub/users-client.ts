import { HostError, hostJson } from '../kit/host-login.ts';
import { useScopedRead } from '../kit/after-outage.ts';
import { displayNameIssue, errorText, userEmailRequired, validUserEmail } from '@polyforge/contract';
import type { AihubUser, IssuedKey, JiraState, SlackState, UserCreate, UsersAccess, UsersCell } from '@polyforge/contract';
import type { UsersAccessRead } from '../kit/settings/types.ts';

const api = '/api/settings/users';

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
  machines: { id: string; operator_id: string; stale: boolean; last_heartbeat_at: string }[]; primary_machine_id: string;
  current?: { id: string; hostname: string };
};

export async function listKeys(profile: string, signal: AbortSignal) {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'keys' })}`, { signal });
  return body.keys as KeyInfo[];
}

export async function listMachines(profile: string, signal: AbortSignal) {
  const body = await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'machines' })}`, { signal });
  return body as Machines;
}

export const revokeKey = (profile: string, id: string) => post({ profile, action: 'revoke', id });
export const setPrimary = (profile: string, machine: string) => post({ profile, action: 'primary', machine });

export async function removeMachine(profile: string, machine: string) {
  try {
    await post({ action: 'machine-remove', profile, machine });
  } catch (error) {
    throw error instanceof HostError && typeof error.body.error === 'string' ? error.reworded(error.body.error) : error;
  }
}

export async function readSlack(profile: string, signal: AbortSignal): Promise<SlackState> {
  return await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'slack' })}`, { signal }) as SlackState;
}
export const connectSlack = (profile: string, tokens: { botToken: string; appToken: string }) => post({ profile, action: 'slack-connect', ...tokens });
export const disconnectSlack = (profile: string) => post({ profile, action: 'slack-disconnect' });
export const slackCode = async (profile: string) => (await post({ profile, action: 'slack-code' })).code as string;
export const unbindSlack = (profile: string) => post({ profile, action: 'slack-unbind' });

export async function readJira(profile: string, signal: AbortSignal): Promise<JiraState> {
  return await hostJson(`${api}/list?${new URLSearchParams({ profile, view: 'jira' })}`, { signal }) as JiraState;
}
export const connectJira = (profile: string, app: { url: string; clientId: string; clientSecret: string }) => post({ profile, action: 'jira-connect', ...app });
export const disconnectJira = (profile: string) => post({ profile, action: 'jira-disconnect' });
export const linkJira = async (profile: string) => (await post({ profile, action: 'jira-link' })).url as string;
export const unlinkJira = (profile: string) => post({ profile, action: 'jira-unlink' });

export async function createUser(input: UserCreate): Promise<AihubUser> {
  return (await post({ action: 'create', ...input })).user as AihubUser;
}

export async function issueKey(profile: string, user: string): Promise<IssuedKey> {
  return (await post({ action: 'key', profile, user })).key as IssuedKey;
}

export const displayNameProblem = (value: string) => {
  const issue = displayNameIssue(value);
  return issue === 'blank' ? '请填写显示名。' : issue === 'long' ? '显示名最多 64 个字符。'
    : issue === 'control' ? '显示名不能含控制字符。' : undefined;
};
export const emailProblem = (value: string, kind: string) => userEmailRequired(kind, value) ? '人类用户须填写邮箱。'
  : value && !validUserEmail(value) ? '邮箱格式无效。' : undefined;

export function useUsersAccess(scope: string | undefined, active: boolean): UsersAccessRead {
  const { current, loading, refresh } = useScopedRead(scope, active, readAccess, errorText);
  return { data: current?.data, loading, error: current?.failure, refresh };
}
