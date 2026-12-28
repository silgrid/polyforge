// The input rules are checked by the page before sending and by the host before AIHub.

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
  /** Why the host could not tell (the AIHub is down, refused the key). */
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

/** No `<` or `>`: git's ident syntax. */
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

/** Whether an email is one address of at most 254 characters; blank is not. */
export function validUserEmail(value: string): boolean {
  return value.length <= userEmailChars && userEmailPattern.test(value);
}

export function userEmailRequired(kind: string, email: string | undefined): boolean {
  return kind === 'human' && !email;
}
