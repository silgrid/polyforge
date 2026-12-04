// render.ts — the human renderers of the management and messaging verbs
// (polyforge#286 dev.29 C3; Go: internal/polyforge/cli/render.go
// renderUsers, renderApiKeys, renderMachines, renderUserSearch,
// renderProjectMembers, renderProjects; verbs_msg.go renderConversations,
// renderMembers, renderMessages, msgText). Byte for byte with Go: fmt's
// %-Ns pads by runes, printTable measures bytes.

import { api, go, type GoType } from '@polyforge/pf-core/contract';
import { goQuote, type Writer } from '../../kernel/index.ts';
import { nullable, orDash, printJSON, printTable } from '../../render/index.ts';
import { decodeStruct, type Raw } from './ops.ts';

/** fmt "%-Ns": s padded with spaces to n runes. */
export function padRunes(s: string, n: number): string {
  const len = [...s].length;
  return len >= n ? s : s + ' '.repeat(n - len);
}

/** fmt "%v" of a []string: "[a b c]" ("[]" for nil). */
function list(v: readonly string[] | null | undefined): string {
  return '[' + (v ?? []).join(' ') + ']';
}

/** renderUsers: the M1 list. */
export function renderUsers(w: Writer, items: readonly api.User[] | null | undefined): void {
  printTable(w, ['ID', 'TYPE', 'ROLE', 'DISPLAY NAME'], (items ?? []).map((u) => [u.id ?? '', u.user_type ?? '', u.role ?? '', u.display_name ?? '']));
}

interface KeyRow {
  id?: string;
  user_id?: string;
  project_id?: string | null;
  revoked_at?: string | null;
}
const KeyList: GoType<{ items?: KeyRow[] | null }> = go.struct('cli.apiKeyList', () => [
  go.field('items', go.slice(go.struct<KeyRow>('cli.apiKeyRow', () => [
    go.field('id', go.string),
    go.field('user_id', go.string),
    go.field('project_id', go.ptr(go.string)),
    go.field('revoked_at', go.ptr(go.string)),
  ]))),
]);

/** renderApiKeys: the M2 list (metadata only, never material); a body that does not decode prints as JSON. */
export function renderApiKeys(w: Writer, raw: Raw): void {
  let l: { items?: KeyRow[] | null };
  try {
    l = decodeStruct(KeyList, raw);
  } catch {
    printJSON(w, raw ?? '');
    return;
  }
  printTable(w, ['ID', 'USER', 'SCOPE', 'REVOKED'], (l.items ?? []).map((k) => [k.id ?? '', k.user_id ?? '', nullable(k.project_id), nullable(k.revoked_at)]));
}

/** renderMachines: the daemon liveness list (M3, admin read face). */
export function renderMachines(w: Writer, l: api.MachinesList): void {
  w.write(`daemons: ${String(l.count ?? 0)} (stale threshold ${String(l.stale_after_seconds ?? 0)}s)\n`);
  const rows = (l.machines ?? []).map((m) => [
    m.id ?? '', orDash(m.role ?? ''), orDash(m.launcher ?? ''), m.mode ?? '', orDash(m.runtime_version ?? ''),
    String((m.live_wi_ids ?? []).length), m.heartbeat_age_seconds === undefined || m.heartbeat_age_seconds === null ? '?' : `${String(m.heartbeat_age_seconds)}s`,
    m.last_heartbeat_at ?? '', m.stale ? 'STALE' : 'alive',
  ]);
  printTable(w, ['ID', 'ROLE', 'LAUNCHER', 'MODE', 'RUNTIME', 'LIVE WI', 'HEARTBEAT AGE', 'LAST HEARTBEAT', 'STATE'], rows);
}

/** api.ListResponse[api.UserSummary]. */
export const UserSummaryList: GoType<{ items?: api.UserSummary[] | null; total?: number | bigint }> = go.struct('api.ListResponse[api.UserSummary]', () => [
  go.field('items', go.slice(api.UserSummary)),
  go.field('total', go.int),
  go.field('cursor', go.ptr(go.string), 'omitempty'),
]);

/** renderUserSearch: one row per match, then a refine hint when the page holds fewer than every match. */
export function renderUserSearch(w: Writer, l: { items?: api.UserSummary[] | null; total?: number | bigint }): void {
  const items = l.items ?? [];
  if (items.length === 0) {
    w.write('no human user matches\n');
    return;
  }
  printTable(w, ['ID', 'TYPE', 'DISPLAY NAME'], items.map((u) => [u.id ?? '', u.user_type ?? '', u.display_name ?? '']));
  const total = l.total ?? 0;
  if (BigInt(total) > BigInt(items.length)) w.write(`showing ${items.length} of ${String(total)} matches: refine the text\n`);
}

/** renderProjectMembers: user id, type, role, display name. */
export function renderProjectMembers(w: Writer, items: readonly api.ProjectMember[] | null | undefined): void {
  printTable(w, ['USER ID', 'TYPE', 'ROLE', 'DISPLAY NAME'], (items ?? []).map((m) => [m.user_id ?? '', m.user_type ?? '', m.role ?? '', m.display_name ?? '']));
}

/** renderProjects: the M3 list; a deactivated project carries its marker beside the name. */
export function renderProjects(w: Writer, items: readonly api.Project[] | null | undefined): void {
  printTable(w, ['ID', 'NAME'], (items ?? []).map((p) => [p.id ?? '', (p.name ?? '') + (p.status === 'deactivated' ? '  (deactivated)' : '')]));
}

// ---- msg -----------------------------------------------------------------------

/**
 * msgText keeps a remote message on one printable line for the human
 * render (terminal escapes and embedded newlines never reach the
 * operator's terminal; --json still passes the raw text through).
 */
export function msgText(s: string | undefined): string {
  let b = '';
  for (const ch of s ?? '') {
    const r = ch.codePointAt(0)!;
    if (r === 0x0a || r === 0x0d) b += ' ';
    else if (r < 0x20 || r === 0x7f || (r >= 0x80 && r < 0xa0)) continue;
    else b += ch;
  }
  return b;
}

/** renderConversations: the conversation list. */
export function renderConversations(w: Writer, convs: readonly api.Conversation[] | null | undefined): void {
  const cs = convs ?? [];
  let b = `${cs.length} conversation(s)\n`;
  for (const c of cs) {
    const group = c.kind === 'group' ? ` name=${goQuote(msgText(c.name))}` : '';
    b += `  ${padRunes(c.id ?? '', 20)} ${padRunes(c.kind ?? '', 6)} last=${String(c.last_seq ?? 0)} unread=${String(c.unread ?? 0)} members=${list(c.members)}${group}\n`;
  }
  w.write(b);
}

/** renderMembers: one conversation's header, then one "<id>  <display name>" line per member; a group's creator is marked. */
export function renderMembers(w: Writer, c: api.Conversation): void {
  const title = c.kind === 'group' ? `group ${goQuote(msgText(c.name))}` : (c.kind ?? '');
  const members = c.members ?? [];
  const names = c.member_names ?? {};
  const nameOf = (id: string): string =>
    names instanceof Map ? (names.get(id) ?? '') : Object.hasOwn(names, id) ? ((names as Record<string, string>)[id] ?? '') : '';
  let b = `${c.id ?? ''} ${title}: ${members.length} member(s)\n`;
  for (const id of members) {
    const mark = (c.created_by ?? '') !== '' && id === c.created_by ? '  (creator)' : '';
    b += `  ${id}  ${msgText(nameOf(id))}${mark}\n`;
  }
  w.write(b);
}

/** renderMessages: "#<seq> <id> <sender>-><conversation>[ about=<wi>]: <text>" per message. */
export function renderMessages(w: Writer, msgs: readonly api.Message[] | null | undefined): void {
  let b = '';
  for (const m of msgs ?? []) {
    const anchor = (m.about_wi ?? '') !== '' ? ' about=' + m.about_wi : '';
    b += `#${String(m.seq ?? 0)} ${m.id ?? ''} ${m.sender_id ?? ''}->${m.conversation_id ?? ''}${anchor}: ${msgText(m.text)}\n`;
  }
  w.write(b);
}
