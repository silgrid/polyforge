import { apiKeysCreate, usersCreate, usersList } from './verbs/admin/ops.ts';
import { hubRows, readRegistry } from './cells.ts';
import { isProfile } from '../../../apps/workstation/service/data-scope.ts';
import type { DefaultHub } from './host-aihub.ts';
import { HttpError, json, readJson, record, writeError } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { readWhoami, userIdPattern, whoamiOf, whoamiUnsupported } from './projects.ts';
import { jsonOf, pfHttpError, PfRefusal, settled } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import type { RouteHandler } from '../../../apps/workstation/service/workspace-index.ts';

// 设置 › AIHub › 用户 (polyforge#286 dev.30, owner W:859): who the host's key is on each AIHub (`pf whoami`, so the page
// lists 用户 for an admin only), an admin's list of the AIHub's users (`pf users list`), a new user (`pf users create`)
// and an AIHub key issued to one (`pf api-keys create --user`), each through the station's in-process pf on that Cell.
// AIHub decides every permission (its admin routes refuse anyone else); the host words the refusals. The key's
// plaintext is AIHub's answer to that one request: the route hands it to the page and keeps nothing.
// Reach: a page signed in to the host only (the service's login); a step or task agent holds no host login and never
// reaches it.

const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;
const bodyBytes = 8 * 1024;
const controls = /\p{Cc}/u;

const usersText = {
  originRequired: '请求须来自本主机页面。',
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
  | { action: 'key'; profile: string; user: string };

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
function failure(result: PfRefusal, write: boolean): HttpError {
  const extra: Data = { detail: result.reason() };
  if (result.declined) {
    const text = result.code === 'AUTH-403' ? usersText.notAdmin : result.code === 'CORE-404' ? usersText.missing
      : result.code === 'CORE-400' ? usersText.invalid : `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`;
    return pfHttpError(result, text, { write, extra });
  }
  return pfHttpError(result, write ? usersText.writeUnknown : '无法读取用户。', { write, extra });
}

const refusedInput = (message: string) => new HttpError(400, message, { ok: false, outcome: 'refused' });

function writeInput(value: unknown): Write {
  const input = record(value);
  if (!input || !isProfile(input.profile)) throw refusedInput('请指定有效的 AIHub。');
  if (input.action === 'key') {
    if (Object.keys(input).length !== 3 || typeof input.user !== 'string' || !userIdPattern.test(input.user)) throw refusedInput('用户标识无效。');
    return { action: 'key', profile: input.profile, user: input.user };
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

/**
 * /api/settings/users[/list]: GET who the key is on each serving Cell, or one Cell's users; POST a new user or a key.
 * `cwd` is where pf runs (the workstation root); every write must name the origin the request's Host matched.
 */
export function createUsersRoute({ pf, cwd, builtin }: {
  pf: Pf; cwd: string;
  /** The default Cell's identity (host-aihub.ts): pf's placeholder default is no AIHub; the built-in one reads 内置. */
  builtin?: () => Promise<DefaultHub>;
}): RouteHandler {
  const writing = new Set<string>();

  async function access(verify: Verify): Promise<Data> {
    const [listed, defaultHub] = await Promise.all([settled(readRegistry(pf, cwd)), builtin?.()]);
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
      return { ...base, issue: result instanceof PfRefusal ? { error: failure(result, false).message, ...(result.code ? { code: result.code } : {}),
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
    if (!Array.isArray(items)) throw new HttpError(502, '无法识别此 AIHub 返回的用户列表。');
    const rows = items.flatMap(raw => userOf(raw) ?? []);
    return { users: rows, total: rows.length };
  }

  async function write(input: Write, verify: Verify): Promise<Data> {
    if (writing.has(input.profile)) throw new HttpError(409, usersText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      const at = { profile: input.profile, cwd };
      const result = await settled(input.action === 'create'
        ? pf.hub('users create', at, async ctx => jsonOf(await usersCreate(ctx, { display_name: input.displayName,
          ...(input.email ? { email: input.email } : {}), user_type: input.kind, role: input.role })), { timeoutMs: writeTimeoutMs })
        : pf.hub('api-keys create', at, async ctx => jsonOf(await apiKeysCreate(ctx, { user: input.user })), { timeoutMs: writeTimeoutMs }));
      if (result instanceof PfRefusal) throw failure(result, true);
      if (input.action === 'create') {
        const user = userOf(result);
        if (!user) throw new HttpError(502, '已新建用户，但无法识别 AIHub 的回答，请刷新核对。', { ok: false, outcome: 'unknown' });
        return { ok: true, user };
      }
      const answer = record(result);
      const token = record(answer?.token);
      const plain = answer?.plain;
      if (typeof token?.id !== 'string' || typeof plain !== 'string' || !plain) {
        throw new HttpError(502, '已发放密钥，但无法识别 AIHub 的回答，请在 AIHub 撤销后重发。', { ok: false, outcome: 'unknown' });
      }
      return { ok: true, key: { id: token.id, name: typeof token.name === 'string' ? token.name : '', plain } };
    } finally { writing.delete(input.profile); }
  }

  return async (req, res, url, { verify, origin }) => {
    const route = /^\/api\/settings\/users(?:\/(list))?$/.exec(url.pathname);
    if (!route) return false;
    const [, part] = route;
    const query = url.searchParams;
    if (req.method === 'POST' && !part) {
      let answer: Data;
      try {
        if (req.headers.origin !== origin.origin) throw new HttpError(403, usersText.originRequired);
        if ([...query.keys()].length) throw refusedInput('查询参数无效。');
        answer = await write(writeInput(await readJson(req, bodyBytes)), verify);
      } catch (error) { throw writeError(error); }
      json(res, 200, answer);
      return true;
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const allowed = part ? ['profile'] : [];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new HttpError(400, '查询参数无效。');
    }
    verify();
    if (!part) {
      json(res, 200, await access(verify));
      return true;
    }
    const profile = query.get('profile');
    if (!isProfile(profile)) throw new HttpError(400, '请指定有效的 AIHub。');
    json(res, 200, await users(profile, verify));
    return true;
  };
}
