import { apiKeysCreate, usersCreate, usersList } from './verbs/admin/ops.ts';
import { hubRows } from './cells.ts';
import { failure as problem, isProfile, record, profileOf, type Accounts, type Data, type ReadInput, type WriteInput as Change } from './service/accounts.ts';
import type { Principal } from '@polyforge/contract';
import { jsonOf, PfRefusal, settled } from '@polyforge/contract/host';
import { rejected } from './service/accounts.ts';
import { readWhoami, userIdPattern, whoamiOf, whoamiUnsupported } from './projects.ts';
import { apiKeysList, apiKeysRevoke, machinesList, machinesPrimary } from './verbs/admin/ops.ts';

const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;
const controls = /\p{Cc}/u;

const usersText = {
  notAdmin: '只有 AIHub 管理员能管理用户。',
  registry: '无法读取 AIHub 列表',
  writeUnknown: '无法确认操作是否已生效，请刷新核对。',
  busy: '此 AIHub 正有一项用户操作进行中，请稍后再试。',
  missing: '用户不存在，请刷新后重试。',
  invalid: '用户信息不符合 AIHub 的要求。',
} as const;

type UserRow = { id: string; displayName: string; email?: string; kind: 'human' | 'machine'; role: 'writer' | 'admin'; keys: number };
type Verify = () => void;
type Write =
  | { action: 'create'; profile: string; displayName: string; email?: string; kind: 'human' | 'machine'; role: 'writer' | 'admin' }
  | { action: 'key'; profile: string; user: string }
  | { action: 'revoke'; profile: string; id: string }
  | { action: 'primary'; profile: string; machine: string };

function line(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' || value.length > max || controls.test(value)) return;
  return value.trim() || undefined;
}

/** One `api.User` as the page reads it; undefined for a row of another shape. */
function userOf(value: unknown): UserRow | undefined {
  const row = record(value);
  const id = row?.id;
  if (typeof id !== 'string' || !userIdPattern.test(id)) return;
  const email = line(row?.email);
  return {
    id, displayName: line(row?.display_name) ?? id, ...(email ? { email } : {}),
    kind: row?.user_type === 'machine' ? 'machine' : 'human', role: row?.role === 'admin' ? 'admin' : 'writer',
    keys: Array.isArray(row?.api_tokens) ? row.api_tokens.length : 0,
  };
}

/** A pf refusal in the page's words; a write's error names its outcome (refused: nothing written; unknown: maybe). */
function failure(result: PfRefusal, write: boolean) {
  const extra: Data = { detail: result.reason() };
  if (result.declined) {
    const text = result.code === 'AUTH-403' ? usersText.notAdmin : result.code === 'CORE-404' ? usersText.missing
      : result.code === 'CORE-400' ? usersText.invalid : `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`;
    return rejected(result, text, { write, extra });
  }
  return rejected(result, write ? usersText.writeUnknown : '无法读取用户。', { write, extra });
}

const refusedInput = (message: string) => problem(400, message, { ok: false, outcome: 'refused' });

function writeInput(value: unknown): Write {
  const input = record(value);
  if (!input || !isProfile(input.profile)) throw refusedInput('请指定有效的 AIHub。');
  if (input.action === 'key') {
    if (Object.keys(input).length !== 3 || typeof input.user !== 'string' || !userIdPattern.test(input.user)) throw refusedInput('用户标识无效。');
    return { action: 'key', profile: input.profile, user: input.user };
  }
  if (input.action === 'primary' || input.action === 'revoke') {
    const id = input.action === 'primary' ? input.machine : input.id;
    if (Object.keys(input).length !== 3 || typeof id !== 'string' || !line(id)) throw refusedInput('标识无效。');
    return input.action === 'primary' ? { action: 'primary', profile: input.profile, machine: id }
      : { action: 'revoke', profile: input.profile, id };
  }
  if (input.action !== 'create') throw refusedInput('不支持的用户操作。');
  const { displayName, email, kind, role } = input;
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (!name || name.length > 64 || controls.test(name)) throw refusedInput('显示名须为 1–64 个字符，不含控制字符。');
  if (kind !== 'human' && kind !== 'machine') throw refusedInput('用户类型无效。');
  if (role !== 'writer' && role !== 'admin') throw refusedInput('用户角色无效。');
  if (email !== undefined && (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email))) throw refusedInput('邮箱格式无效。');
  if (kind === 'human' && !email) throw refusedInput('人类用户须填写邮箱。');
  if (Object.keys(input).some(key => !['action', 'profile', 'displayName', 'email', 'kind', 'role'].includes(key))) throw refusedInput('请求字段无效。');
  return { action: 'create', profile: input.profile, displayName: name, ...(email ? { email: email as string } : {}), kind, role };
}

export function createUsers({ pf, cwd, registry: registryRead, builtin }: Accounts) {
  const writing = new Set<string>();

  async function access(verify: Verify): Promise<Data> {
    const [listed, defaultHub] = await Promise.all([settled(registryRead()), builtin?.()]);
    verify();
    if (listed instanceof PfRefusal) return { cells: [], unavailable: `${usersText.registry}（${listed.detail}）` };
    const rows = (hubRows(listed) ?? []).filter(({ profile, state }) => (state === 'serving' || state === 'degraded')
      && !(profile === 'default' && defaultHub?.identity === 'placeholder'));
    const hubs = await Promise.all(rows.map(async ({ profile }) => {
      const base = { profile, ...(profile === 'default' && defaultHub?.identity === 'builtin' ? { builtin: true } : {}) };
      const result = await readWhoami(pf, { profile, cwd }, readTimeoutMs);
      const who = whoamiOf(result);
      if ('me' in who) return { ...base, me: { id: who.me.id, displayName: who.me.displayName, kind: who.me.kind, admin: who.me.admin } };
      if ('missing' in who) return { ...base, issue: { error: whoamiUnsupported } };
      return { ...base, issue: result instanceof PfRefusal ? { error: failure(result, false).detail, ...(result.code ? { code: result.code } : {}),
        detail: result.reason() } : { error: '无法识别此 AIHub 返回的账号信息。' } };
    }));
    verify();
    return { cells: hubs };
  }

  async function users(profile: string, verify: Verify): Promise<Data> {
    const result = await settled(pf.hub('users list', { profile, cwd }, async ctx => jsonOf(await usersList(ctx)), { timeoutMs: readTimeoutMs }));
    verify();
    if (result instanceof PfRefusal) throw failure(result, false);
    const items = record(result)?.items;
    if (!Array.isArray(items)) throw problem(502, '无法识别此 AIHub 返回的用户列表。');
    const rows = items.flatMap(raw => userOf(raw) ?? []);
    return { users: rows, total: rows.length };
  }

  async function keys(profile: string, verify: Verify) {
    const result = await settled(pf.hub('api-keys list', { profile, cwd }, async ctx => jsonOf(await apiKeysList(ctx)), { timeoutMs: readTimeoutMs }));
    verify();
    if (result instanceof PfRefusal) throw failure(result, false);
    const rows = record(result)?.items;
    if (!Array.isArray(rows)) throw problem(502, '无法识别此 AIHub 返回的密钥列表。');
    return { keys: rows.flatMap(value => {
      const row = record(value);
      if (typeof row?.id !== 'string' || typeof row.user_id !== 'string') return [];
      const { id, user_id, project_id, revoked_at } = row;
      return [{ id, user_id, project_id: line(project_id) ?? null, revoked_at: line(revoked_at) ?? null }];
    }) };
  }

  async function machines(profile: string, verify: Verify) {
    const at = { profile, cwd };
    const [result, me] = await Promise.all([
      settled(pf.hub('machines list', at, async ctx => jsonOf(await machinesList(ctx)), { timeoutMs: readTimeoutMs })),
      readWhoami(pf, at, readTimeoutMs),
    ]);
    verify();
    if (result instanceof PfRefusal) throw failure(result, false);
    if (me instanceof PfRefusal) throw failure(me, false);
    const rows = record(result)?.machines;
    if (!Array.isArray(rows) && rows !== null) throw problem(502, '无法识别此 AIHub 返回的主机列表。');
    return { primary_machine_id: line(record(me)?.primary_machine_id) ?? '', machines: (rows ?? []).flatMap(value => {
      const row = record(value);
      if (typeof row?.id !== 'string') return [];
      const operator = line(row.operator_id);
      return [{ id: row.id, stale: row.stale === true, ...(operator ? { operator_id: operator } : {}) }];
    }) };
  }

  async function write(input: Write, verify: Verify): Promise<Data> {
    if (writing.has(input.profile)) throw problem(409, usersText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      const at = { profile: input.profile, cwd };
      if (input.action === 'primary' || input.action === 'revoke') {
        const options = { timeoutMs: writeTimeoutMs };
        const result = await settled(input.action === 'primary'
          ? pf.hub('machines primary', at, ctx => machinesPrimary(ctx, input), options)
          : pf.hub('api-keys revoke', at, ctx => apiKeysRevoke(ctx, input), options));
        if (result instanceof PfRefusal) throw failure(result, true);
        return { ok: true };
      }
      const result = await settled(input.action === 'create'
        ? pf.hub('users create', at, async ctx => jsonOf(await usersCreate(ctx, { display_name: input.displayName,
          ...(input.email ? { email: input.email } : {}), user_type: input.kind, role: input.role })), { timeoutMs: writeTimeoutMs })
        : pf.hub('api-keys create', at, async ctx => jsonOf(await apiKeysCreate(ctx, { user: input.user })), { timeoutMs: writeTimeoutMs }));
      if (result instanceof PfRefusal) throw failure(result, true);
      if (input.action === 'create') {
        const user = userOf(result);
        if (!user) throw problem(502, '已新建用户，但无法识别 AIHub 的回答，请刷新核对。', { ok: false, outcome: 'unknown' });
        return { ok: true, user };
      }
      const answer = record(result);
      const token = record(answer?.token);
      const plain = answer?.plain;
      if (typeof token?.id !== 'string' || typeof plain !== 'string' || !plain) {
        throw problem(502, '已发放密钥，但无法识别 AIHub 的回答，请在 AIHub 撤销后重发。', { ok: false, outcome: 'unknown' });
      }
      return { ok: true, key: { id: token.id, name: typeof token.name === 'string' ? token.name : '', plain } };
    } finally { writing.delete(input.profile); }
  }

  return {
    access: (_p: Principal, input: ReadInput, _signal: AbortSignal) => access(input.verify),
    list(_p: Principal, input: ReadInput & { view?: string | null }, _signal: AbortSignal) {
      const profile = profileOf(input);
      if (input.view == null) return users(profile, input.verify);
      if (input.view === 'keys') return keys(profile, input.verify);
      if (input.view === 'machines') return machines(profile, input.verify);
      throw problem(400, '查询参数无效。');
    },
    write: (_p: Principal, input: Change, _signal: AbortSignal) => write(writeInput(input.body), input.verify),
  };
}
