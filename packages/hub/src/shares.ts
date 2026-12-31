import {
  isShareKind,
  SHARE_CONTENT_MAX_BYTES,
  type Principal,
  type ShareAction,
  type ShareHubStatus,
  type ShareKind,
  type ShareMark,
  type ShareOrigin,
  type ShareRow,
  type SharesReply,
} from '@polyforge/contract';
import { PfRefusal, settled, type api } from '@polyforge/contract/host';
import { failure as problem, line } from '@polyforge/kernel';
import { hubRows } from './cells.ts';
import type { DefaultHub } from './host-aihub.ts';
import { shown } from './projects.ts';
import { isProfile, record, rejected, type Accounts, type Data, type WriteInput } from './service/accounts.ts';

const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;

type MaybePromise<T> = T | Promise<T>;
type Verify = () => void;

export type SharePayload = { item: string; name: string; note: string; version: string; content: unknown };

export type ShareKindPort = {
  take(id: string, version: string): MaybePromise<SharePayload>;
  mark(id: string, version: string, mark: ShareMark): MaybePromise<void>;
  install(received: { name: string; content: unknown; origin: ShareOrigin }, as?: string): MaybePromise<{ id: string }>;
  compare(id: string, content: unknown): MaybePromise<unknown>;
  adopt(id: string, content: unknown, origin: ShareOrigin): MaybePromise<void>;
  keep(id: string, hash: string): MaybePromise<void>;
  origin(id: string): MaybePromise<ShareOrigin | undefined>;
};

export type ShareKinds = Record<ShareKind, ShareKindPort>;
export type SharesOptions = Pick<Accounts, 'pf' | 'cwd' | 'registry' | 'builtin'> & { kinds: ShareKinds };
export type ShareListInput = { verify: Verify; kind?: string | null };
export type ShareContentInput = {
  verify: Verify;
  kind?: string | null;
  hub?: string | null;
  user?: string | null;
  item?: string | null;
  as?: string | null;
};
export type ShareContentReply = { row: ShareRow; content: unknown; compare?: unknown };

const kindLabels: Record<ShareKind, string> = { agent: '智能体', skill: '技能', workflow: '工作流' };
const refusedInput = (message: string) => problem(400, message, { ok: false, outcome: 'refused' });
const isOldHub = (result: PfRefusal) => result.code === 'HTTP-404' || result.code === 'HTTP-405';

function tooLargeText(kind?: ShareKind, bytes?: number): string {
  if (!kind || !bytes) return '内容太大，最多公开 1 MB。';
  const mb = Math.max(1.1, Math.round((bytes * 10) / SHARE_CONTENT_MAX_BYTES) / 10).toFixed(1);
  return `这个${kindLabels[kind]}有 ${mb} MB，最多公开 1 MB。`;
}

function hubErrorText(result: PfRefusal): string {
  if (result.timedOut) return '超时未返回';
  if (result.code === 'AUTH-401') return 'AIHub 不接受此连接的密钥';
  return shown(result.detail) || result.reason() || '连接失败';
}

function shareFailure(
  result: PfRefusal,
  { write, kind, action, bytes }: { write: boolean; kind?: ShareKind; action?: 'publish' | 'withdraw' | 'read'; bytes?: number },
) {
  const extra: Data = { detail: result.reason() };
  if (!result.declined) {
    return rejected(result, write ? '无法确认操作是否已生效，请刷新核对。' : '无法读取 AIHub 上的公开内容。', { write, extra });
  }
  if (isOldHub(result)) return rejected(result, '这个 AIHub 还没升级到能公开的版本。', { write, extra });
  if (result.code === 'CORE-413') return rejected(result, tooLargeText(kind, bytes), { write, extra });
  if (result.code === 'CORE-422') {
    const pattern = typeof result.extra?.pattern === 'string' ? result.extra.pattern : '';
    const text = pattern ? `内容里有像密钥的文字（${pattern}），没有公开，删掉后再试。` : '内容里有像密钥的文字，没有公开，删掉后再试。';
    return rejected(result, text, { write, extra: { ...extra, ...(pattern && { pattern }) } });
  }
  if (result.code === 'AUTH-403') {
    const text = action === 'publish'
      ? '没有权限公开到这个 AIHub（只限单个项目的密钥不能公开）。'
      : action === 'withdraw'
        ? '没有权限撤下这一项（只有公开的人或管理员用不限项目的密钥才能撤下）。'
        : '没有权限读取这个 AIHub 上的公开内容。';
    return rejected(result, text, { write, extra });
  }
  if (result.code === 'CORE-404') return rejected(result, '这一项在 AIHub 上已经不在了，请刷新后重试。', { write, extra });
  if (result.code === 'AUTH-401') return rejected(result, 'AIHub 不接受此连接的密钥。', { write, extra });
  if (result.code === 'CORE-400') return rejected(result, '内容不符合 AIHub 的要求。', { write, extra });
  if (result.code === 'DAEMON-410') return rejected(result, shown(result.detail) || '执行引擎正在启动，请稍后再试。', { write, extra });
  const code = result.code ? `（${result.code}）` : '';
  return rejected(result, `操作被 AIHub 拒绝${code}。`, { write, extra });
}

function shareRow(hub: string, item: api.SharedItem): ShareRow {
  const { content: _content, kind, ...rest } = item;
  return { hub, kind: kind as ShareKind, ...rest };
}

function originOf(hub: string, item: api.SharedItem): ShareOrigin {
  return {
    hub,
    user: item.user_id,
    item: item.item,
    by: item.user_name,
    version: item.version,
    at: item.shared_at,
    hash: item.hash,
  };
}

function parseContent(raw: string | undefined): unknown {
  if (typeof raw !== 'string' || !raw) throw problem(502, 'AIHub 返回的内容为空。');
  try {
    return JSON.parse(raw);
  } catch {
    throw problem(502, 'AIHub 返回的内容无法解析。');
  }
}

function isExcludedDefault(profile: string, defaultHub: DefaultHub | undefined): boolean {
  return profile === 'default' && (defaultHub?.identity === 'builtin' || defaultHub?.identity === 'placeholder');
}

function requireText(value: unknown, message: string): string {
  const text = line(value);
  if (!text) throw refusedInput(message);
  return text;
}

function requireKeys(input: Data, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw refusedInput('请求字段无效。');
  }
}

function requireHub(value: unknown): string {
  if (!isProfile(value)) throw refusedInput('请指定有效的 AIHub。');
  return value;
}

function parseAction(value: unknown): ShareAction {
  const input = record(value);
  if (!input || !isShareKind(input.kind)) throw refusedInput('请指定有效的类型。');
  const { action, kind } = input;
  if (action === 'publish') {
    requireKeys(input, ['action', 'kind', 'hub', 'id', 'version']);
    return { action, kind, hub: requireHub(input.hub), id: requireText(input.id, '请指定要公开的项目。'), version: requireText(input.version, '请指定要公开的版本。') };
  }
  if (action === 'withdraw') {
    requireKeys(input, ['action', 'kind', 'hub', 'user', 'item']);
    return { action, kind, hub: requireHub(input.hub), user: requireText(input.user, '请指定公开者。'), item: requireText(input.item, '请指定要撤下的项目。') };
  }
  if (action === 'install') {
    requireKeys(input, ['action', 'kind', 'hub', 'user', 'item', 'as']);
    if (input.as !== undefined && typeof input.as !== 'string') throw refusedInput('新名称无效。');
    const hub = requireHub(input.hub);
    const user = requireText(input.user, '请指定公开者。');
    const item = requireText(input.item, '请指定要安装的项目。');
    return { action, kind, hub, user, item, ...(input.as !== undefined && { as: input.as }) };
  }
  if (action === 'adopt') {
    requireKeys(input, ['action', 'kind', 'id']);
    return { action, kind, id: requireText(input.id, '请指定要更新的项目。') };
  }
  if (action === 'keep') {
    requireKeys(input, ['action', 'kind', 'id', 'hash']);
    return { action, kind, id: requireText(input.id, '请指定项目。'), hash: requireText(input.hash, '请指定版本摘要。') };
  }
  throw refusedInput('不支持的公开操作。');
}

export function createShares({ pf, cwd, registry: registryRead, builtin, kinds }: SharesOptions) {
  async function assertSharedHub(profile: string): Promise<void> {
    if (profile !== 'default') return;
    if (isExcludedDefault(profile, await builtin?.())) {
      throw refusedInput('内置 AIHub 不能用于公开，请选择和队友共用的 AIHub。');
    }
  }

  async function fetchShare(
    hub: string,
    kind: ShareKind,
    user: string,
    item: string,
    { write, signal, verify }: { write: boolean; signal: AbortSignal; verify: Verify },
  ): Promise<{ fetched: api.SharedItem; parsed: unknown }> {
    await assertSharedHub(hub);
    const fetched = await settled(
      pf.hub('shares get', { profile: hub, cwd }, ctx => ctx.hub.getShare(kind, user, item, { signal }), { timeoutMs: readTimeoutMs }),
    );
    verify();
    if (fetched instanceof PfRefusal) throw shareFailure(fetched, { write, action: 'read' });
    return { fetched, parsed: parseContent(fetched.content) };
  }

  async function list(_p: Principal, input: ShareListInput, signal: AbortSignal): Promise<SharesReply> {
    const kind = input.kind ? input.kind : undefined;
    if (kind !== undefined && !isShareKind(kind)) throw problem(400, '请指定有效的类型。');
    const [listed, defaultHub] = await Promise.all([settled(registryRead()), builtin?.()]);
    input.verify();
    if (listed instanceof PfRefusal) {
      throw rejected(listed, '无法读取 AIHub 列表。', { write: false, extra: { detail: listed.reason() } });
    }
    const active = (hubRows(listed) ?? []).filter(
      ({ profile, state }) => (state === 'serving' || state === 'degraded') && !isExcludedDefault(profile, defaultHub),
    );
    const results = await Promise.all(active.map(async ({ profile }) => {
      const reply = await settled(
        pf.hub('shares list', { profile, cwd }, ctx => ctx.hub.listShares(kind, { signal }), { timeoutMs: readTimeoutMs }),
      );
      if (reply instanceof PfRefusal) {
        const hub: ShareHubStatus = isOldHub(reply) ? { hub: profile, old: true } : { hub: profile, error: hubErrorText(reply) };
        return { hub, rows: [] as ShareRow[] };
      }
      const rows = (reply.items ?? []).filter(entry => isShareKind(entry.kind)).map(entry => shareRow(profile, entry));
      return { hub: { hub: profile } as ShareHubStatus, rows };
    }));
    input.verify();
    const hubs = results.map(({ hub }) => hub);
    const rows = results.flatMap(({ rows: items }) => items).sort((a, b) => b.shared_at.localeCompare(a.shared_at));
    return { hubs, rows };
  }

  async function content(_p: Principal, input: ShareContentInput, signal: AbortSignal): Promise<ShareContentReply> {
    if (!isShareKind(input.kind)) throw problem(400, '请指定有效的类型。');
    if (!isProfile(input.hub)) throw problem(400, '请指定有效的 AIHub。');
    const user = line(input.user);
    const item = line(input.item);
    if (!user || !item) throw problem(400, '请指定要查看的公开项。');
    const localId = input.as == null ? undefined : line(input.as);
    if (input.as != null && !localId) throw problem(400, '本机编号无效。');
    const { fetched, parsed } = await fetchShare(input.hub, input.kind, user, item, { write: false, signal, verify: input.verify });
    const compare = localId === undefined ? undefined : await kinds[input.kind].compare(localId, parsed);
    input.verify();
    return { row: shareRow(input.hub, fetched), content: parsed, ...(compare !== undefined && { compare }) };
  }

  async function publish(action: Extract<ShareAction, { action: 'publish' }>, signal: AbortSignal): Promise<Data> {
    await assertSharedHub(action.hub);
    const port = kinds[action.kind];
    const taken = await port.take(action.id, action.version);
    const encoded = JSON.stringify(taken.content);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    if (bytes > SHARE_CONTENT_MAX_BYTES) {
      throw problem(413, tooLargeText(action.kind, bytes), { ok: false, outcome: 'refused', code: 'CORE-413' });
    }
    const req: api.ShareRequest = { name: taken.name, note: taken.note, version: taken.version, content: encoded };
    const published = await settled(
      pf.hub('shares put', { profile: action.hub, cwd }, ctx => ctx.hub.putShare(action.kind, taken.item, req, { signal }), { timeoutMs: writeTimeoutMs }),
    );
    if (published instanceof PfRefusal) {
      throw shareFailure(published, { write: true, kind: action.kind, action: 'publish', bytes });
    }
    await port.mark(action.id, taken.version, { hub: action.hub, hash: published.hash });
    return { ok: true, row: shareRow(action.hub, published) };
  }

  async function write(_p: Principal, input: WriteInput, signal: AbortSignal): Promise<Data> {
    const action = parseAction(input.body);
    input.verify();
    const port = kinds[action.kind];
    if (action.action === 'keep') {
      await port.keep(action.id, action.hash);
      return { ok: true };
    }
    if (action.action === 'publish') return publish(action, signal);
    if (action.action === 'withdraw') {
      await assertSharedHub(action.hub);
      const removed = await settled(
        pf.hub('shares delete', { profile: action.hub, cwd }, ctx => ctx.hub.deleteShare(action.kind, action.user, action.item, { signal }), { timeoutMs: writeTimeoutMs }),
      );
      if (removed instanceof PfRefusal) throw shareFailure(removed, { write: true, action: 'withdraw' });
      return { ok: true };
    }
    if (action.action === 'install') {
      const { fetched, parsed } = await fetchShare(action.hub, action.kind, action.user, action.item, { write: true, signal, verify: input.verify });
      const { id } = await port.install({ name: fetched.name, content: parsed, origin: originOf(action.hub, fetched) }, action.as);
      return { ok: true, id };
    }
    const origin = await port.origin(action.id);
    if (!origin) throw problem(409, '这一项不是从 AIHub 安装的。', { ok: false, outcome: 'refused' });
    const { fetched, parsed } = await fetchShare(origin.hub, action.kind, origin.user, origin.item, { write: true, signal, verify: input.verify });
    await port.adopt(action.id, parsed, originOf(origin.hub, fetched));
    return { ok: true, row: shareRow(origin.hub, fetched) };
  }

  return { list, content, write };
}
