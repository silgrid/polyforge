import {
  isShareKind,
  SHARE_CONTENT_MAX_BYTES,
  type Principal,
  type ShareAction,
  type ShareContentReply,
  type ShareHubStatus,
  type ShareKind,
  type ShareMark,
  type ShareOrigin,
  type ShareRow,
  type SharesReply,
  type ShareWriteReply,
} from '@polyforge/contract';
import { PfRefusal, settled, type api } from '@polyforge/contract/host';
import { failure as problem, line } from '@polyforge/kernel';
import { hubRows } from './cells.ts';
import type { DefaultHub } from './host-aihub.ts';
import { shown } from './projects.ts';
import {
  isProfile,
  readTimeoutMs,
  record,
  refusedInput,
  rejected,
  writeTimeoutMs,
  type Accounts,
  type Data,
  type Verify,
  type WriteInput,
} from './service/accounts.ts';

type MaybePromise<T> = T | Promise<T>;

export type SharePayload = {
  item: string;
  name: string;
  note: string;
  version: string;
  content: unknown;
};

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
type SharesOptions = Pick<Accounts, 'pf' | 'cwd' | 'registry' | 'builtin'> & { kinds: ShareKinds };
type ShareListInput = { verify: Verify; kind?: string | null };
type ShareContentInput = {
  verify: Verify;
  kind?: string | null;
  hub?: string | null;
  user?: string | null;
  item?: string | null;
  as?: string | null;
};

const kindLabels: Record<ShareKind, string> = {
  agent: '智能体',
  skill: '技能',
  workflow: '工作流',
  automation: '自动化任务',
};

const actionFields: Record<ShareAction['action'], readonly string[]> = {
  publish: ['hub', 'id', 'version'],
  withdraw: ['hub', 'user', 'item'],
  install: ['hub', 'user', 'item'],
  adopt: ['id'],
  keep: ['id', 'hash'],
};

const isOldHub = (result: PfRefusal) => result.code === 'HTTP-404' || result.code === 'HTTP-405';

const isUnsupportedAutomation = (result: PfRefusal, kind?: ShareKind): boolean =>
  kind === 'automation' &&
  result.code === 'CORE-400' &&
  /^kind "automation" is not one of\b/.test(result.detail ?? '');

function tooLargeText(kind: ShareKind, bytes: number): string {
  const mb = Math.max(1.1, Math.round((bytes * 10) / SHARE_CONTENT_MAX_BYTES) / 10).toFixed(1);
  return `这个${kindLabels[kind]}有 ${mb} MB，最多公开 1 MB。`;
}

function hubErrorText(result: PfRefusal, kind?: ShareKind): string {
  if (isUnsupportedAutomation(result, kind)) return '这个 AIHub 还不支持自动化，先升级它';
  if (result.timedOut) return '超时未返回';
  if (result.code === 'AUTH-401') return 'AIHub 不接受此连接的密钥';
  if (!result.declined && !result.busy) return '连不上';
  return shown(result.detail) || result.reason();
}

function shareFailure(
  result: PfRefusal,
  { write, kind, action, bytes }: { write: boolean; kind?: ShareKind; action?: 'publish' | 'withdraw'; bytes?: number },
) {
  const extra: Data = { detail: result.reason() };
  if (!result.declined) {
    const text = write ? '无法确认操作是否已生效，请刷新核对。' : '无法读取 AIHub 上的公开内容。';
    return rejected(result, text, { write, extra });
  }
  if (isOldHub(result)) {
    return rejected(result, '此 AIHub 版本过低，暂不支持公开。', { write, extra });
  }
  if (result.code === 'CORE-413') {
    return rejected(result, tooLargeText(kind!, bytes!), { write, extra });
  }
  if (result.code === 'CORE-422') {
    const pattern = typeof result.extra?.pattern === 'string' ? result.extra.pattern : '';
    const hint = pattern ? `（${pattern}）` : '';
    const text = `内容中含有疑似密钥的文字${hint}，未公开，删除后再试。`;
    return rejected(result, text, { write, extra: { ...extra, ...(pattern && { pattern }) } });
  }
  if (result.code === 'AUTH-403') {
    const text = action === 'publish'
      ? '没有权限公开到这个 AIHub（只限单个项目的密钥不能公开）。'
      : '没有权限取消公开此项（仅公开人或管理员使用不限项目的密钥才能取消公开）。';
    return rejected(result, text, { write, extra });
  }
  if (result.code === 'CORE-404') {
    return rejected(result, '这一项在 AIHub 上已经不在了，请刷新后重试。', { write, extra });
  }
  if (isUnsupportedAutomation(result, kind)) {
    return rejected(result, '这个 AIHub 还不支持自动化，先升级它。', { write, extra: {} });
  }
  if (result.code === 'CORE-400') {
    return rejected(result, '内容不符合 AIHub 的要求。', { write, extra });
  }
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

function parseAction(value: unknown): ShareAction {
  const input = record(value);
  if (!input || !isShareKind(input.kind)) throw refusedInput('请求字段无效。');
  const action = input.action;
  if (typeof action !== 'string' || !Object.hasOwn(actionFields, action)) {
    throw refusedInput('请求字段无效。');
  }
  const required = actionFields[action as ShareAction['action']];
  const extraFields = action === 'install' ? ['as'] : action === 'adopt' ? ['hash'] : [];
  const allowed = ['action', 'kind', ...required, ...extraFields];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw refusedInput('请求字段无效。');
  }
  const parsed: Data = { action, kind: input.kind };
  for (const field of required) {
    const raw = input[field];
    const text = field === 'hub' ? (isProfile(raw) ? raw : '') : line(raw);
    if (!text) throw refusedInput('请求字段无效。');
    parsed[field] = text;
  }
  if (action === 'install' && input.as !== undefined) {
    if (typeof input.as !== 'string') throw refusedInput('请求字段无效。');
    parsed.as = input.as;
  }
  if (action === 'adopt') {
    if (input.hash !== undefined) {
      const hash = line(input.hash);
      if (!hash) throw refusedInput('请求字段无效。');
      parsed.hash = hash;
    } else if (input.kind === 'automation') {
      throw refusedInput('请求字段无效。');
    }
  }
  return parsed as unknown as ShareAction;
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
    { signal, verify }: { signal: AbortSignal; verify: Verify },
  ): Promise<{ fetched: api.SharedItem; parsed: unknown }> {
    await assertSharedHub(hub);
    const fetched = await settled(
      pf.hub(
        'shares get',
        { profile: hub, cwd },
        ctx => ctx.hub.getShare(kind, user, item, { signal }),
        { timeoutMs: readTimeoutMs },
      ),
    );
    verify();
    if (fetched instanceof PfRefusal) throw shareFailure(fetched, { write: false, kind });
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
    const configured = (hubRows(listed) ?? []).filter(
      ({ profile, state }) => state !== 'removed' && !isExcludedDefault(profile, defaultHub),
    );
    const results = await Promise.all(configured.map(async ({ profile, state, row }) => {
      if (state !== 'serving' && state !== 'degraded') {
        const message = shown(typeof row.reason === 'string' ? row.reason : undefined);
        const error = message || (state === 'invalid' ? '连接配置无效' : '连接尚未就绪');
        return { hub: { hub: profile, error } as ShareHubStatus, rows: [] as ShareRow[] };
      }
      const reply = await settled(
        pf.hub(
          'shares list',
          { profile, cwd },
          ctx => ctx.hub.listShares(kind, { signal }),
          { timeoutMs: readTimeoutMs },
        ),
      );
      if (reply instanceof PfRefusal) {
        const hub: ShareHubStatus = isOldHub(reply)
          ? { hub: profile, old: true }
          : { hub: profile, error: hubErrorText(reply, kind) };
        return { hub, rows: [] as ShareRow[] };
      }
      const rows = (reply.items ?? []).map(entry => shareRow(profile, entry));
      return { hub: { hub: profile } as ShareHubStatus, rows };
    }));
    input.verify();
    const hubs = results.map(({ hub }) => hub);
    const rows = results
      .flatMap(({ rows: items }) => items)
      .sort((a, b) => b.shared_at.localeCompare(a.shared_at));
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
    const { fetched, parsed } = await fetchShare(input.hub, input.kind, user, item, { signal, verify: input.verify });
    const compare = localId === undefined ? undefined : await kinds[input.kind].compare(localId, parsed);
    input.verify();
    return {
      row: shareRow(input.hub, fetched),
      content: parsed,
      ...(compare !== undefined && { compare }),
    } as ShareContentReply;
  }

  async function publish(action: Extract<ShareAction, { action: 'publish' }>, signal: AbortSignal): Promise<ShareWriteReply> {
    await assertSharedHub(action.hub);
    const port = kinds[action.kind];
    const taken = await port.take(action.id, action.version);
    const encoded = JSON.stringify(taken.content);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    if (bytes > SHARE_CONTENT_MAX_BYTES) {
      throw problem(413, tooLargeText(action.kind, bytes), { ok: false, outcome: 'refused', code: 'CORE-413' });
    }
    const req: api.ShareRequest = {
      name: taken.name,
      note: taken.note,
      version: taken.version,
      content: encoded,
    };
    const published = await settled(
      pf.hub(
        'shares put',
        { profile: action.hub, cwd },
        ctx => ctx.hub.putShare(action.kind, taken.item, req, { signal }),
        { timeoutMs: writeTimeoutMs },
      ),
    );
    if (published instanceof PfRefusal) {
      throw shareFailure(published, { write: true, kind: action.kind, action: 'publish', bytes });
    }
    await port.mark(action.id, taken.version, { hub: action.hub, hash: published.hash });
    return { ok: true, row: shareRow(action.hub, published) };
  }

  async function write(_p: Principal, input: WriteInput, signal: AbortSignal): Promise<ShareWriteReply> {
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
        pf.hub(
          'shares delete',
          { profile: action.hub, cwd },
          ctx => ctx.hub.deleteShare(action.kind, action.user, action.item, { signal }),
          { timeoutMs: writeTimeoutMs },
        ),
      );
      if (removed instanceof PfRefusal) {
        throw shareFailure(removed, { write: true, kind: action.kind, action: 'withdraw' });
      }
      return { ok: true };
    }
    if (action.action === 'install') {
      const { fetched, parsed } = await fetchShare(action.hub, action.kind, action.user, action.item, { signal, verify: input.verify });
      const { id } = await port.install(
        { name: fetched.name, content: parsed, origin: originOf(action.hub, fetched) },
        action.as,
      );
      return { ok: true, id };
    }
    const origin = await port.origin(action.id);
    if (!origin) throw problem(409, '这一项不是从 AIHub 安装的。', { ok: false, outcome: 'refused' });
    const { fetched, parsed } = await fetchShare(origin.hub, action.kind, origin.user, origin.item, { signal, verify: input.verify });
    if (action.kind === 'automation' && fetched.hash !== action.hash) {
      throw problem(409, '这个自动化任务在 AIHub 上又有新改动，请重新查看脚本后再确认。', {
        ok: false,
        outcome: 'refused',
        reason: 'changed',
      });
    }
    await port.adopt(action.id, parsed, originOf(origin.hub, fetched));
    return { ok: true, row: shareRow(origin.hub, fetched) };
  }

  return { list, content, write };
}
