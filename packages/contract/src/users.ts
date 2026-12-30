export type UserKind = 'human' | 'machine';
export type UserRole = 'writer' | 'admin';
export type AihubUser = { id: string; displayName: string; email?: string; kind: UserKind; role: UserRole; keys: number };
export type UserCreate = { profile: string; displayName: string; email?: string; kind: UserKind; role: UserRole };
export type IssuedKey = { id: string; name: string; plain: string };
export type UserWrite =
  | ({ action: 'create' } & UserCreate)
  | { action: 'key'; profile: string; user: string }
  | { action: 'revoke'; profile: string; id: string }
  | { action: 'primary'; profile: string; machine: string } | { action: 'machine-remove'; profile: string; machine: string }
  | { action: 'slack-connect'; profile: string; botToken: string; appToken: string }
  | { action: 'slack-disconnect'; profile: string } | { action: 'slack-code'; profile: string } | { action: 'slack-unbind'; profile: string }
  | { action: 'jira-connect'; profile: string; url: string; clientId: string; clientSecret: string }
  | { action: 'jira-disconnect'; profile: string } | { action: 'jira-link'; profile: string } | { action: 'jira-unlink'; profile: string };

/** `connected`: this AIHub has a Slack app; `online`: it is reached now, else `reason` says why once known; `bound`: the reader's own account is. */
export type SlackState = { connected: boolean; workspace?: string; online: boolean; reason?: string; bound: boolean };

/** `name`: the reader's own name in Jira, absent until linked; `broken`: that login has expired. */
export type JiraState = { connected: boolean; url?: string; client_id?: string; name?: string; broken?: boolean };

export type UsersCell = {
  profile: string; builtin?: true; server?: string;
  me?: { id: string; displayName: string; kind: UserKind; admin: boolean };
  issue?: { error: string; code?: string; detail?: string };
};
export type UsersAccess = { cells: UsersCell[] };

export const userNameChars = 64;
export const userEmailChars = 254;
export const userEmailPattern = /^[^\s@]+@[^\s@]+$/;
const controls = /\p{Cc}/u;

export function displayNameIssue(value: string): 'blank' | 'long' | 'control' | undefined {
  if (!value.trim()) return 'blank';
  if (value.length > userNameChars) return 'long';
  if (controls.test(value)) return 'control';
}

export function gitNameIssue(value: unknown, required: boolean): string | undefined {
  const name = typeof value === 'string' ? value.trim() : value ?? '';
  if (name === '') return required ? '请填写名字。' : undefined;
  if (typeof name !== 'string' || name.length > 100 || /[<>\u0000-\u001f\u007f]/.test(name)) return '名字不能超过 100 个字符，也不能含 < > 或换行。';
}

export function gitEmailIssue(value: unknown): string | undefined {
  const email = typeof value === 'string' ? value.trim() : '';
  if (email.length > userEmailChars || !/^[^\s<>@]+@[^\s<>@]+$/.test(email)) return '请填写有效的邮箱，例如 you@example.com。';
}

export function isUserKind(value: unknown): value is UserKind {
  return value === 'human' || value === 'machine';
}
export function isUserRole(value: unknown): value is UserRole {
  return value === 'writer' || value === 'admin';
}

export function validUserEmail(value: string): boolean {
  return value.length <= userEmailChars && userEmailPattern.test(value);
}

export function userEmailRequired(kind: string, email: string | undefined): boolean {
  return kind === 'human' && !email;
}
