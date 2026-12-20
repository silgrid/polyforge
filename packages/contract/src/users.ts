// 设置 → AIHub → 用户: the host's /api/settings/users routes (packages/hub/src/users.ts) and the page that reads and
// changes them (ui/hub users-client.ts), with the input rules both check: the page before sending, the host before AIHub.

export type UserKind = 'human' | 'machine';
export type UserRole = 'writer' | 'admin';
export type AihubUser = { id: string; displayName: string; email?: string; kind: UserKind; role: UserRole; keys: number };
export type UserCreate = { profile: string; displayName: string; email?: string; kind: UserKind; role: UserRole };
/** A key just issued: `plain` is its only copy. */
export type IssuedKey = { id: string; name: string; plain: string };
export type UserWrite =
  | ({ action: 'create' } & UserCreate)
  | { action: 'key'; profile: string; user: string }
  | { action: 'revoke'; profile: string; id: string }
  | { action: 'primary'; profile: string; machine: string };

/** Only an admin's AIHub offers 用户. */
export type UsersCell = {
  profile: string; builtin?: true; server?: string;
  me?: { id: string; displayName: string; kind: UserKind; admin: boolean };
  /** Why the host could not tell (the AIHub is down, refused the key, too old). */
  issue?: { error: string; code?: string; detail?: string };
};
export type UsersAccess = { cells: UsersCell[] };

export const userNameChars = 64;
export const userEmailChars = 254;
export const userEmailPattern = /^[^\s@]+@[^\s@]+$/;
const controls = /\p{Cc}/u;

/** Why a display name is refused, or undefined: blank, longer than 64 characters, or with a control character. */
export function displayNameIssue(value: string): 'blank' | 'long' | 'control' | undefined {
  if (!value.trim()) return 'blank';
  if (value.length > userNameChars) return 'long';
  if (controls.test(value)) return 'control';
}

/** Whether a value is a user kind or role AIHub accepts. */
export function isUserKind(value: unknown): value is UserKind {
  return value === 'human' || value === 'machine';
}
export function isUserRole(value: unknown): value is UserRole {
  return value === 'writer' || value === 'admin';
}

/** Whether an email is one address of at most 254 characters; blank is not. */
export function validUserEmail(value: string): boolean {
  return value.length <= userEmailChars && userEmailPattern.test(value);
}

/** Whether a user of `kind` must carry an email. */
export function userEmailRequired(kind: string, email: string | undefined): boolean {
  return kind === 'human' && !email;
}
