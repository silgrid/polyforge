import { api, go, type GoType } from '../../../../../packages/contract/index.ts';
import { type Writer } from '../../kernel/index.ts';
import { nullable, orDash, printJSON, printTable } from '../../render/index.ts';
import { decodeStruct, type Raw } from '@polyforge/hub';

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
