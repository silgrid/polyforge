import { hostname } from 'node:os';
import { apiKeysCreate, usersCreate, usersList } from './verbs/admin/ops.ts';
import { hubRows } from './cells.ts';
import { isProfile, record, profileOf, type Accounts, type Data, type ReadInput, type WriteInput as Change } from './service/accounts.ts';
import { displayNameIssue, isUserKind, isUserRole, userEmailRequired, validUserEmail } from '@polyforge/contract';
import type { AihubUser, Principal, UserWrite } from '@polyforge/contract';
import { jsonOf, PfRefusal, settled, type api } from '@polyforge/contract/host';
import { rejected } from './service/accounts.ts';
import { failure as problem, line } from '@polyforge/kernel';
import { readWhoami, shown, userIdPattern, whoamiOf } from './projects.ts';
import { apiKeysList, apiKeysRevoke, machinesList, machinesPrimary } from './verbs/admin/ops.ts';

const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;

const usersText = {
  notAdmin: '只有 AIHub 管理员能管理用户。',
  machinesNotAdmin: '没有权限管理这个 AIHub 的主机。',
  registry: '无法读取 AIHub 列表',
  writeUnknown: '无法确认操作是否已生效，请刷新核对。',
  busy: '此 AIHub 正有一项用户操作进行中，请稍后再试。',
  missing: '用户不存在，请刷新后重试。',
  invalid: '用户信息不符合 AIHub 的要求。',
  slackNotAdmin: '只有 AIHub 管理员能接上或断开 Slack。',
  slackUnread: '无法读取 Slack 的状态。',
  jiraNotAdmin: '只有 AIHub 管理员能接上或断开 Jira。',
  jiraUnread: '无法读取 Jira 的状态。',
} as const;

type Verify = () => void;

function userOf(row: api.User): AihubUser {
  return {
    id: row.id, displayName: shown(row.display_name) || row.id, ...(row.email ? { email: row.email } : {}),
    kind: row.user_type === 'machine' ? 'machine' : 'human', role: row.role === 'admin' ? 'admin' : 'writer', keys: row.api_tokens?.length ?? 0,
  };
}

function failure(result: PfRefusal, write: boolean, denied: string = usersText.notAdmin) {
  const extra: Data = { detail: result.reason() };
  if (result.declined) {
    const text = result.code === 'AUTH-403' ? denied : result.code === 'CORE-404' ? usersText.missing
      : result.extra?.reason === 'SLACK_TOKEN' || result.extra?.reason === 'JIRA' ? result.detail
      : result.code === 'CORE-400' ? usersText.invalid : `pf 拒绝了请求${result.code ? `（${result.code}）` : ''}。`;
    return rejected(result, text, { write, extra });
  }
  return rejected(result, write ? usersText.writeUnknown : '无法读取用户。', { write, extra });
}

function removalFailure(result: PfRefusal) {
  const { code, extra } = result;
  const text = extra?.reason === 'MACHINE_ONLINE' ? '这台机器又上线了，没有移除。'
    : extra?.reason === 'MACHINE_HOLDS_WORK' ? `这台机器手上还有工单：${String(extra.held_slugs).replaceAll(' ', '、')}。先强制接管（在会话里让 AI 做），再来移除。`
      : code === 'CORE-404' ? 'AIHub 里没有这台机器，请刷新。'
        : code === 'HTTP-404' || code === 'HTTP-405' ? 'AIHub 还没升级到能移除机器的版本。' : undefined;
  return text ? rejected(result, text, { write: true, extra: { detail: result.reason() } }) : failure(result, true, usersText.machinesNotAdmin);
}

const refusedInput = (message: string) => problem(400, message, { ok: false, outcome: 'refused' });

function writeInput(value: unknown): UserWrite {
  const input = record(value);
  if (!input || !isProfile(input.profile)) throw refusedInput('请指定有效的 AIHub。');
  if (input.action === 'key') {
    if (Object.keys(input).length !== 3 || typeof input.user !== 'string' || !userIdPattern.test(input.user)) throw refusedInput('用户标识无效。');
    return { action: 'key', profile: input.profile, user: input.user };
  }
  if (input.action === 'primary' || input.action === 'machine-remove' || input.action === 'revoke') {
    const id = input.action === 'revoke' ? input.id : input.machine;
    if (Object.keys(input).length !== 3 || typeof id !== 'string' || !line(id)) throw refusedInput('标识无效。');
    return input.action === 'revoke' ? { action: 'revoke', profile: input.profile, id }
      : { action: input.action, profile: input.profile, machine: id };
  }
  if (input.action === 'slack-connect') {
    const { botToken, appToken } = input;
    if (Object.keys(input).length !== 4 || typeof botToken !== 'string' || typeof appToken !== 'string') throw refusedInput('请填写两个 Token。');
    return { action: 'slack-connect', profile: input.profile, botToken, appToken };
  }
  if (input.action === 'jira-connect') {
    const { url, clientId, clientSecret } = input;
    if (Object.keys(input).length !== 5 || typeof url !== 'string' || typeof clientId !== 'string' || typeof clientSecret !== 'string') {
      throw refusedInput('请填写 AIHub 的地址、Client ID 和 Client Secret。');
    }
    return { action: 'jira-connect', profile: input.profile, url, clientId, clientSecret };
  }
  if (input.action === 'slack-disconnect' || input.action === 'slack-code' || input.action === 'slack-unbind'
    || input.action === 'jira-disconnect' || input.action === 'jira-link' || input.action === 'jira-unlink') {
    if (Object.keys(input).length !== 2) throw refusedInput('请求字段无效。');
    return { action: input.action, profile: input.profile };
  }
  if (input.action !== 'create') throw refusedInput('不支持的用户操作。');
  const { displayName, email, kind, role } = input;
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (displayNameIssue(name)) throw refusedInput('显示名须为 1–64 个字符，不含控制字符。');
  if (!isUserKind(kind)) throw refusedInput('用户类型无效。');
  if (!isUserRole(role)) throw refusedInput('用户角色无效。');
  if (email !== undefined && (typeof email !== 'string' || !validUserEmail(email))) throw refusedInput('邮箱格式无效。');
  if (userEmailRequired(kind, email)) throw refusedInput('人类用户须填写邮箱。');
  if (Object.keys(input).some(key => !['action', 'profile', 'displayName', 'email', 'kind', 'role'].includes(key))) throw refusedInput('请求字段无效。');
  return { action: 'create', profile: input.profile, displayName: name, ...(email ? { email: email as string } : {}), kind, role };
}

export function machineRemovals() {
  const counts = new Map<string, number>();
  const count = (profile: string) => counts.get(profile) ?? 0;
  return { count, add(profile: string) { counts.set(profile, count(profile) + 1); } };
}

export function createUsers({ pf, cwd, registry: registryRead, builtin, machineRemoved }: Accounts) {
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
    const answer = record(result) as { items: api.User[] | null } | undefined;
    if (!answer) throw problem(502, '无法识别此 AIHub 返回的用户列表。');
    const rows = (answer.items ?? []).map(userOf);
    return { users: rows, total: rows.length };
  }

  async function keys(profile: string, verify: Verify) {
    const result = await settled(pf.hub('api-keys list', { profile, cwd }, async ctx => jsonOf(await apiKeysList(ctx)), { timeoutMs: readTimeoutMs }));
    verify();
    if (result instanceof PfRefusal) throw failure(result, false);
    const answer = record(result) as { items: { id: string; user_id: string; project_id: string | null; revoked_at: string | null }[] | null } | undefined;
    if (!answer) throw problem(502, '无法识别此 AIHub 返回的密钥列表。');
    return { keys: (answer.items ?? []).map(({ id, user_id, project_id, revoked_at }) => ({ id, user_id, project_id, revoked_at })) };
  }

  async function machines(profile: string, verify: Verify) {
    const at = { profile, cwd };
    const [result, me, listed] = await Promise.all([
      settled(pf.hub('machines list', at, async ctx => jsonOf(await machinesList(ctx)), { timeoutMs: readTimeoutMs })),
      readWhoami(pf, at, readTimeoutMs),
      registryRead().catch(() => undefined),
    ]);
    verify();
    if (result instanceof PfRefusal) throw failure(result, false, usersText.machinesNotAdmin);
    if (me instanceof PfRefusal) throw failure(me, false, usersText.machinesNotAdmin);
    const answer = record(result) as api.MachinesList | undefined;
    if (!answer) throw problem(502, '无法识别此 AIHub 返回的主机列表。');
    const self = record(me) as api.Me | undefined;
    const own = (answer.machines ?? []).filter(({ operator_id }) => operator_id === self?.id)
      .sort((a, b) => Date.parse(b.last_heartbeat_at) - Date.parse(a.last_heartbeat_at));
    const localId = line(hubRows(listed)?.find(row => row.profile === profile)?.row.machine_id);
    return { primary_machine_id: self?.primary_machine_id ?? '',
      ...(localId ? { current: { id: localId, hostname: hostname() } } : {}),
      machines: own.map(({ id, stale, operator_id, last_heartbeat_at }) => ({ id, stale, operator_id, last_heartbeat_at })) };
  }

  async function slack(profile: string, verify: Verify): Promise<Data> {
    const result = await settled(pf.hub('slack', { profile, cwd }, ctx => ctx.hub.slackStatus(), { timeoutMs: readTimeoutMs }));
    verify();
    if (result instanceof PfRefusal) throw rejected(result, usersText.slackUnread, { write: false, extra: { detail: result.reason() } });
    return { ...result };
  }

  async function jira(profile: string, verify: Verify): Promise<Data> {
    const result = await settled(pf.hub('jira', { profile, cwd }, ctx => ctx.hub.jiraStatus(), { timeoutMs: readTimeoutMs }));
    verify();
    if (result instanceof PfRefusal) throw rejected(result, usersText.jiraUnread, { write: false, extra: { detail: result.reason() } });
    return { ...result };
  }

  async function write(input: UserWrite, verify: Verify): Promise<Data> {
    if (writing.has(input.profile)) throw problem(409, usersText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      const at = { profile: input.profile, cwd };
      if (input.action === 'slack-connect' || input.action === 'slack-disconnect' || input.action === 'slack-code' || input.action === 'slack-unbind') {
        const result = await settled(pf.hub(input.action, at, async ({ hub }): Promise<Data> => {
          if (input.action === 'slack-code') return { ...await hub.slackCode() };
          if (input.action === 'slack-connect') await hub.connectSlack({ bot_token: input.botToken, app_token: input.appToken });
          else await (input.action === 'slack-unbind' ? hub.unbindSlack() : hub.disconnectSlack());
          return {};
        }, { timeoutMs: writeTimeoutMs }));
        if (result instanceof PfRefusal) throw failure(result, true, usersText.slackNotAdmin);
        return { ok: true, ...result };
      }
      if (input.action === 'jira-connect' || input.action === 'jira-disconnect' || input.action === 'jira-link' || input.action === 'jira-unlink') {
        const result = await settled(pf.hub(input.action, at, async ({ hub }): Promise<Data> => {
          if (input.action === 'jira-link') return { ...await hub.linkJira() };
          if (input.action === 'jira-connect') await hub.connectJira({ url: input.url, client_id: input.clientId, client_secret: input.clientSecret });
          else await (input.action === 'jira-unlink' ? hub.unlinkJira() : hub.disconnectJira());
          return {};
        }, { timeoutMs: writeTimeoutMs }));
        if (result instanceof PfRefusal) throw failure(result, true, usersText.jiraNotAdmin);
        return { ok: true, ...result };
      }
      if (input.action === 'machine-remove') {
        const result = await settled(pf.hub('machines remove', at, ({ hub }) => hub.removeMachine(input.machine), { timeoutMs: writeTimeoutMs }));
        if (result instanceof PfRefusal) throw removalFailure(result);
        machineRemoved?.(input.profile);
        return { ok: true };
      }
      if (input.action === 'primary' || input.action === 'revoke') {
        const options = { timeoutMs: writeTimeoutMs };
        const result = await settled(input.action === 'primary'
          ? pf.hub('machines primary', at, ctx => machinesPrimary(ctx, input), options)
          : pf.hub('api-keys revoke', at, ctx => apiKeysRevoke(ctx, input), options));
        if (result instanceof PfRefusal) throw failure(result, true, input.action === 'primary' ? usersText.machinesNotAdmin : undefined);
        return { ok: true };
      }
      const result = await settled(input.action === 'create'
        ? pf.hub('users create', at, async ctx => jsonOf(await usersCreate(ctx, { display_name: input.displayName,
          ...(input.email ? { email: input.email } : {}), user_type: input.kind, role: input.role })), { timeoutMs: writeTimeoutMs })
        : pf.hub('api-keys create', at, async ctx => jsonOf(await apiKeysCreate(ctx, { user: input.user })), { timeoutMs: writeTimeoutMs }));
      if (result instanceof PfRefusal) throw failure(result, true);
      if (input.action === 'create') {
        const user = record(result) as api.User | undefined;
        if (!user) throw problem(502, '已新建用户，但无法识别 AIHub 的回答，请刷新核对。', { ok: false, outcome: 'unknown' });
        return { ok: true, user: userOf(user) };
      }
      const answer = record(result) as { plain: string; token: api.APIToken } | undefined;
      if (!answer) throw problem(502, '已发放密钥，但无法识别 AIHub 的回答，请在 AIHub 撤销后重发。', { ok: false, outcome: 'unknown' });
      return { ok: true, key: { id: answer.token.id, name: answer.token.name, plain: answer.plain } };
    } finally { writing.delete(input.profile); }
  }

  return {
    access: (_p: Principal, input: ReadInput, _signal: AbortSignal) => access(input.verify),
    list(_p: Principal, input: ReadInput & { view?: string | null }, _signal: AbortSignal) {
      const profile = profileOf(input);
      if (input.view == null) return users(profile, input.verify);
      if (input.view === 'keys') return keys(profile, input.verify);
      if (input.view === 'machines') return machines(profile, input.verify);
      if (input.view === 'slack') return slack(profile, input.verify);
      if (input.view === 'jira') return jira(profile, input.verify);
      throw problem(400, '查询参数无效。');
    },
    write: (_p: Principal, input: Change, _signal: AbortSignal) => write(writeInput(input.body), input.verify),
  };
}
