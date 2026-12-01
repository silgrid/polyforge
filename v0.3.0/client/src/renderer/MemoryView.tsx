import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { errorText } from '../shared/contract.ts';
import { ListEnd } from './PagedList.tsx';
import type { ListEndState } from './PagedList.tsx';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { ScopePicker, ScopeState, useScope } from './ScopePicker.tsx';
import type { DataScope } from './ScopePicker.tsx';
import { Button, EmptyState, ErrorDetail } from './ui/index.ts';
import './memory-view.css';

type MemoryItem = { id: string; title: string; project: string; type: string; updatedAt: string };
type Memory = MemoryItem & { text: string };
type Listing = { items: MemoryItem[]; nextCursor?: string; unavailable?: string };
/** The selected Pair as request parameters: profile and project, and the workspace outside the global view. */
type Pair = Readonly<Record<string, string>>;
type Filters = { pair: Pair; q: string };
type Icon = ComponentType<{ name: 'arrow' | 'back' | 'folder' | 'link' | 'search' }>;
export type MemoryReference = Pick<Memory, 'id' | 'title' | 'text'>;
type Actions = {
  icon: Icon;
  /** Title of the editable session a reference attaches to; undefined while none is open. */
  target?: string;
  /**
   * The registered workspace the target session runs in; unset for a general conversation or an uninitialized
   * directory. Only a memory of a Pair in this workspace can be referenced.
   */
  sessionWorkspace?: string;
  /** IDs of the memories the current session references: at most one, a new reference replaces it. */
  referencedIds?: readonly string[];
  /** IDs of the references whose text was cut to fit the 100,000-character message limit. */
  truncatedIds?: readonly string[];
  /**
   * Attaches or detaches one memory reference. Omit where no session can hold references (AIHub).
   * A reference that does not fit the message at all is not attached: it stays out of referencedIds.
   */
  onToggleReference?: (memory: MemoryReference) => void;
};
type ConnectionAction = { label: string; run: () => void };

// pf's memory kinds (aihub owns the namespace: doc|experience|fact|methodology|rule),
// plus the named types the polyforge skill writes. Anything else shows its raw type.
const memoryTypeLabels: Record<string, string> = {
  'doc.design': '设计', 'doc.review': '评审', 'doc.decision': '决策', 'doc.audit': '审计', 'doc.module-map': '模块地图',
  'experience.wrap': '工单总结',
};
const memoryKindLabels: Record<string, string> = { doc: '文档', experience: '经验', fact: '事实', methodology: '方法论', rule: '规则' };
function memoryTypeLabel(type: string) {
  if (Object.hasOwn(memoryTypeLabels, type)) return memoryTypeLabels[type];
  const kind = type.split('.')[0];
  return Object.hasOwn(memoryKindLabels, kind) ? memoryKindLabels[kind] : type;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isMemoryItem(value: unknown): value is MemoryItem {
  const row = record(value);
  return typeof row.id === 'string' && row.id.length > 0 && typeof row.title === 'string'
    && typeof row.project === 'string' && typeof row.type === 'string' && typeof row.updatedAt === 'string';
}

async function getMemory(path: string, signal: AbortSignal) {
  const response = await fetch(path, {
    method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (response.status === 401) throw new Error('无法读取记忆，请检查主机登录。');
  if (response.status === 403) throw new Error('所选 AIHub · 项目不属于此工作空间，无法读取记忆。');
  if (!response.ok) throw new Error(`记忆请求失败（HTTP ${response.status}）。`);
  return record(await response.json().catch(() => undefined));
}

async function readListing({ pair, q }: Filters, cursor: string | undefined, signal: AbortSignal): Promise<Listing> {
  const query = new URLSearchParams(pair);
  if (q) query.set('q', q);
  if (cursor) query.set('cursor', cursor);
  // The answer also names the Pair it read and the Pairs in scope; the picker already holds both.
  const { items, nextCursor, unavailable } = await getMemory(`/api/memory?${query}`, signal);
  if (!Array.isArray(items) || !items.every(isMemoryItem)
      || (nextCursor !== undefined && typeof nextCursor !== 'string')
      || (unavailable !== undefined && typeof unavailable !== 'string')) {
    throw new Error('主机返回了无效的记忆列表。');
  }
  if (items.some(item => item.project !== pair.project)) throw new Error('主机返回了其他项目的记忆。');
  return { items, nextCursor, unavailable };
}

const memoryKey = ({ id, project }: MemoryItem) => JSON.stringify([project, id]);
const detailPath = ({ id }: MemoryItem, pair: Pair) => `/api/memory/${encodeURIComponent(id)}?${new URLSearchParams(pair)}`;

async function readDetail(item: MemoryItem, pair: Pair, signal: AbortSignal): Promise<Memory> {
  const { memory } = await getMemory(detailPath(item, pair), signal);
  const { text } = record(memory);
  if (!isMemoryItem(memory) || memoryKey(memory) !== memoryKey(item) || typeof text !== 'string') {
    throw new Error('主机返回了无效的记忆详情。');
  }
  return { ...memory, text };
}

function mergeItems(existing: MemoryItem[], incoming: MemoryItem[]) {
  return [...new Map([...existing, ...incoming].map(row => [memoryKey(row), row])).values()];
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
function updatedLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return '今天';
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? '昨天' : dateFormat.format(date);
}

function MemoryNote({ message, error = false, detail, retry }: { message: string; error?: boolean; detail?: string; retry?: () => void }) {
  return <div className="memory-note">
    {error ? <ErrorDetail detail={detail}>{message}</ErrorDetail> : <p role="status">{message}</p>}
    {retry && <Button onClick={retry}>重试</Button>}
  </div>;
}

/** Why the open session cannot take a reference to this Pair's memories; undefined when it can (or none is open). */
function referenceRefusal(target: string | undefined, sessionWorkspace: string | undefined, workspace: { path: string; name: string } | undefined) {
  if (target === undefined) return;
  if (sessionWorkspace === undefined) return `「${target}」不在工作空间中，不能引用记忆。`;
  if (workspace?.path !== sessionWorkspace) {
    return `此记忆属于工作空间「${workspace?.name ?? '其他'}」，只能引用到该工作空间的会话。`;
  }
}

function MemoryDetail({ item, pair, workspace, target, sessionWorkspace, referencedIds, truncatedIds, onToggleReference, icon: Icon }: Actions & {
  item: MemoryItem; pair: Pair; workspace?: { path: string; name: string };
}) {
  const [result, setResult] = useState<{ memory: Memory } | { error: string }>();
  const [retry, setRetry] = useState(0);
  // Set by 引用到当前会话. The toggle and the references it changes render together, so a memory that is
  // still not referenced afterwards found no room in the draft.
  const [attached, setAttached] = useState(false);
  const referenced = referencedIds?.includes(item.id) ?? false;
  const refusal = referenceRefusal(target, sessionWorkspace, workspace);
  const note = target === undefined ? '请先打开可编辑的会话。'
    : refusal ?? (referenced ? truncatedIds?.includes(item.id) ? `已引用到「${target}」，正文已截断。` : `已引用到「${target}」。`
      : attached ? '草稿接近 100,000 字符上限，无法引用此记忆。'
        : referencedIds?.length ? `「${target}」已引用另一条记忆，引用此条将替换它。` : '');
  useEffect(() => {
    const controller = new AbortController();
    void readDetail(item, pair, controller.signal).then(memory => {
      if (!controller.signal.aborted) setResult({ memory });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [item, pair, retry]);

  const row = result && 'memory' in result ? result.memory : item;
  return <>
    <h2 tabIndex={-1}>{row.title}</h2>
    <div className="memory-detail-meta">
      <span className="memory-tag memory-tag-project">{row.project}</span>
      <span className="memory-tag" title={row.type}>{memoryTypeLabel(row.type)}</span>
      <time dateTime={row.updatedAt} title={row.updatedAt}>{updatedLabel(row.updatedAt)}</time>
    </div>
    {!result ? <MemoryNote message="正在读取记忆详情…" />
      : 'error' in result ? <MemoryNote message={result.error} error retry={() => {
        setResult(undefined);
        setRetry(count => count + 1);
      }} />
        : <>
          {/* The body is Markdown, rendered as a session reply is (no raw HTML). */}
          {result.memory.text ? <div className="memory-text"><SafeSessionMarkdown text={result.memory.text} /></div>
            : <p className="memory-text memory-text-empty">此记忆没有正文。</p>}
          {onToggleReference && <>
            {!refusal && <Button className="memory-insert" disabled={target === undefined} icon={<Icon name="link" />}
              title={target === undefined ? undefined : referenced ? `从「${target}」移除此引用` : `引用到「${target}」`}
              onClick={() => {
                const { id, title, text } = result.memory;
                setAttached(!referenced);
                onToggleReference({ id, title, text });
              }}>{referenced ? '取消引用' : '引用到当前会话'}</Button>}
            <p className="memory-insert-note" role="status">{note}</p>
          </>}
        </>}
  </>;
}

function MemoryResults({ pair, q, workspace, icon: Icon, ...actions }: Actions & Filters & { workspace?: { path: string; name: string } }) {
  const [listing, setListing] = useState<Listing>();
  const [selected, setSelected] = useState<string>();
  const detail = useRef<HTMLElement>(null);
  const focusSelection = useRef(false);
  const [pending, setPending] = useState<{ cursor?: string } | undefined>({});
  const [failure, setFailure] = useState<{ message: string; cursor?: string }>();
  // The scope was read again (a workspace or Cell changed): read the first page again, the current one staying on screen.
  const [readFor, setReadFor] = useState(pair);
  if (readFor !== pair) {
    setReadFor(pair);
    setPending({});
    setFailure(undefined);
  }
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const { cursor } = pending;
    const timer = window.setTimeout(() => {
      void readListing({ pair, q }, cursor, controller.signal).then(page => {
        if (controller.signal.aborted) return;
        // A later page the host could not read is no page: the rows read so far stay, its reason shows at the list's end.
        if (cursor && page.unavailable !== undefined) {
          setFailure({ message: `无法读取更多记忆${page.unavailable ? `：${page.unavailable}` : '。'}`, cursor });
          setPending(undefined);
          return;
        }
        setListing(previous => ({
          ...page,
          items: mergeItems(cursor && previous && page.unavailable === undefined ? previous.items : [], page.items),
          nextCursor: page.nextCursor === cursor ? undefined : page.nextCursor,
        }));
        setPending(undefined);
      }).catch(error => {
        if (controller.signal.aborted) return;
        setFailure({ message: errorText(error), cursor });
        setPending(undefined);
      });
    }, q && !cursor ? 180 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [pair, q, pending]);

  const available = listing && listing.unavailable === undefined;
  const rows = available ? listing.items : [];
  const active = rows.find(row => memoryKey(row) === selected) ?? rows[0];
  const activeKey = active && memoryKey(active);
  useLayoutEffect(() => {
    // The detail scrolls on its own: another memory starts at its top.
    if (detail.current) detail.current.scrollTop = 0;
  }, [activeKey]);
  useLayoutEffect(() => {
    if (focusSelection.current) {
      detail.current?.querySelector('h2')?.focus();
      focusSelection.current = false;
    }
  }, [active]);
  // The first page's read (no cursor) is the list's own state; a later page's is the list end's.
  const firstPending = pending && !pending.cursor;
  const firstFailure = failure && !failure.cursor ? failure : undefined;
  const end: ListEndState = failure?.cursor ? 'error' : pending?.cursor ? 'loading' : listing?.nextCursor ? 'more' : 'done';
  function loadMore() {
    if (failure?.cursor) {
      setFailure(undefined);
      setPending({ cursor: failure.cursor });
    } else if (!pending && listing?.nextCursor) setPending({ cursor: listing.nextCursor });
  }

  function select(row: MemoryItem) {
    const key = memoryKey(row);
    if (active && memoryKey(active) === key) detail.current?.querySelector('h2')?.focus();
    else {
      focusSelection.current = true;
      setSelected(key);
    }
  }

  return <>
    <section className="memory-list" aria-label="记忆列表">
      {rows.length > 0 && <ul>
        {rows.map(row => <li key={memoryKey(row)}>
          <button type="button" className="memory-row" aria-current={active && memoryKey(row) === memoryKey(active) ? 'true' : undefined}
            onClick={() => select(row)}>
            <span className="memory-row-icon"><Icon name="folder" /></span>
            <span className="memory-row-content"><strong>{row.title}</strong>
              <small>{row.project} · <span title={row.type}>{memoryTypeLabel(row.type)}</span> · <time dateTime={row.updatedAt} title={row.updatedAt}>{updatedLabel(row.updatedAt)}</time></small>
            </span><Icon name="arrow" />
          </button>
        </li>)}
      </ul>}
      {firstFailure ? <MemoryNote message={firstFailure.message} error retry={() => {
        setFailure(undefined);
        setPending({});
      }} /> : firstPending ? <MemoryNote message="正在读取记忆…" />
        : listing?.unavailable !== undefined ? <MemoryNote error
          message="无法读取此项目的记忆。" detail={listing.unavailable} />
          : available && !rows.length && !listing.nextCursor ? <MemoryNote message={q ? '没有匹配的记忆' : '暂无记忆'} />
            : available ? <ListEnd state={end} error={failure?.message} onLoad={loadMore} noun="记忆" count={rows.length} /> : null}
    </section>
    <section className="memory-detail" ref={detail} aria-label="记忆详情">
      {active ? <MemoryDetail key={memoryKey(active)} item={active} pair={pair} workspace={workspace} icon={Icon} {...actions} />
        : <p className="memory-detail-empty">{pending ? '正在加载列表…' : '暂无详情'}</p>}
    </section>
  </>;
}

/**
 * The memories of one Pair (Cell·项目). With `scope` the Pair is picked within a workspace — the session's by default —
 * and a memory can be referenced only by a session of that same workspace; without it the view is global (AIHub).
 */
export function MemoryView({ blocked, onBack, icon: Icon, connectionAction, onAddWorkspace, scope, workspaceRevision, ...actions }: Actions & {
  blocked?: string; onBack: () => void; connectionAction?: ConnectionAction; scope?: DataScope;
  /** Opens the add-workspace dialog, offered when no workspace is registered yet. */
  onAddWorkspace?: () => void;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [search, setSearch] = useState('');
  const range = useScope(scope, 'pair', !blocked, workspaceRevision);
  const { status } = range;
  const q = search.trim();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <main className="memory-workspace" aria-labelledby="memory-heading">
    <div className="memory-content">
      <button type="button" className="shell-button memory-back" onClick={onBack}><Icon name="back" />返回会话</button>
      <h1 id="memory-heading" ref={heading} tabIndex={-1}>记忆</h1>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState> : <>
        {/* Without a list the picker stays above the note, so another workspace can still be picked. */}
        {status.kind !== 'ready' && <ScopePicker scope={range} className="memory-scope" />}
        {status.kind !== 'ready' ? <ScopeState scope={range} configure={connectionAction} addWorkspace={onAddWorkspace} />
          : <div className="memory-columns">
          <div className="memory-filters">
            <label className="memory-search"><Icon name="search" />
              <input type="search" aria-label="搜索记忆标题或正文" placeholder="搜索记忆标题或正文" value={search}
                onChange={event => setSearch(event.target.value)} />
            </label>
            {/* The scope dropdown ends the search row (split-prototype work.js 按项目筛选记忆). */}
            <ScopePicker scope={range} />
          </div>
          <MemoryResults key={JSON.stringify([range.key, q])} pair={range.params} q={q} workspace={range.workspace} icon={Icon} {...actions} />
        </div>}
      </>}
    </div>
  </main>;
}
