import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { errorText } from '../shared/contract.ts';
import { record } from '../shared/wire.ts';
import { ListEnd, usePagedRead } from './PagedList.tsx';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { ChoiceSelect, ListSearch } from './CheckboxSelect.tsx';
import { ScopePicker, ScopeState, useScope } from './ScopePicker.tsx';
import type { DataScope } from './ScopePicker.tsx';
import { Button, EmptyState, ErrorDetail } from './ui/index.ts';
import { BackIcon } from './ui/icons.tsx';
import { fetchWithLogin } from './host-login.ts';
import './list-filters.css';
import './memory-view.css';

type MemoryItem = { id: string; title: string; project: string; type: string; updatedAt: string };
type Memory = MemoryItem & { text: string };
type Listing = { rows: MemoryItem[]; next?: string; unavailable?: string };
/** The selected Pair as request parameters: profile and project, and the workspace outside the global view. */
type Pair = Readonly<Record<string, string>>;
type Filters = { pair: Pair; q: string };
type Icon = ComponentType<{ name: 'arrow' | 'folder' | 'link' | 'search' }>;
/** What a reference carries into the session's draft (SessionView's toggleReference). */
type ReferencedMemory = Pick<Memory, 'id' | 'title' | 'text'>;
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
  onToggleReference?: (memory: ReferencedMemory) => void;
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
/**
 * The 记忆类型 filter's choices (owner 2026-12-02): the named types, then the kinds but 文档 (a doc type without a name of
 * its own still lists under 全部类型). A memory lists under the label it shows (memoryTypeLabel): 经验 is
 * experience.* but experience.wrap, which shows as 工单总结.
 */
const memoryTypeChoices = [...Object.values(memoryTypeLabels), ...Object.entries(memoryKindLabels).flatMap(([kind, label]) =>
  kind === 'doc' ? [] : [label])];

function isMemoryItem(value: unknown): value is MemoryItem {
  const row = record(value);
  return typeof row.id === 'string' && row.id.length > 0 && typeof row.title === 'string'
    && typeof row.project === 'string' && typeof row.type === 'string' && typeof row.updatedAt === 'string';
}

async function getMemory(path: string, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetchWithLogin(path, { method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('无法连接主机，请稍后重试。', { cause: error });
  }
  if (response.status === 401) throw new Error('无法读取记忆，请检查主机登录。');
  if (response.status === 403) throw new Error('所选 AIHub · 项目不属于此工作空间，无法读取记忆。');
  if (!response.ok) throw new Error(`记忆请求失败（HTTP ${response.status}）。`);
  return record(await response.json().catch(() => undefined));
}

function listPath({ pair, q }: Filters) {
  const query = new URLSearchParams(pair);
  if (q) query.set('q', q);
  return `/api/memory?${query}`;
}

/** Resolves after `ms`, or rejects once `signal` aborts. */
function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

/** One page of the list at `path` (listPath). */
async function readListing(path: string, cursor: string | undefined, signal: AbortSignal): Promise<Listing> {
  const query = new URLSearchParams(path.slice(path.indexOf('?') + 1));
  // A search's first page waits for the typing to pause: each key is a new path, which aborts the wait.
  if (query.has('q') && !cursor) await delay(180, signal);
  if (cursor) query.set('cursor', cursor);
  // The answer also names the Pair it read and the Pairs in scope; the picker already holds both.
  const { items, nextCursor, unavailable } = await getMemory(`/api/memory?${query}`, signal);
  if (!Array.isArray(items) || !items.every(isMemoryItem)
      || (nextCursor !== undefined && typeof nextCursor !== 'string')
      || (unavailable !== undefined && typeof unavailable !== 'string')) {
    throw new Error('主机返回了无效的记忆列表。');
  }
  if (items.some(item => item.project !== query.get('project'))) throw new Error('主机返回了其他项目的记忆。');
  // A later page the host could not read is no page: the rows read so far stay, its reason shows at the list's end.
  if (cursor && unavailable !== undefined) throw new Error(`无法读取更多记忆${unavailable ? `：${unavailable}` : '。'}`);
  // A page naming its own cursor as the next would read itself forever: the list ends there.
  return { rows: items, next: nextCursor === cursor ? undefined : nextCursor, unavailable };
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

function MemoryResults({ pair, q, type, workspace, icon: Icon, ...actions }: Actions & Filters & {
  /** The 记忆类型 shown ('' every type; memoryTypeChoices' labels). */
  type: string;
  workspace?: { path: string; name: string };
}) {
  const [selected, setSelected] = useState<string>();
  const detail = useRef<HTMLElement>(null);
  const focusSelection = useRef(false);
  // A new `pair` (the scope read again: a workspace or Cell changed) reads the first page again, the rows staying on screen.
  const paged = usePagedRead(listPath({ pair, q }), readListing, memoryKey, pair);
  const first = paged.first;
  const listing = first?.value;
  const available = listing !== undefined && listing.unavailable === undefined;
  // The type, like the work items' type, filters the pages read so far: the list's end stays in view and reads on
  // (ListEnd) until the list fills or 「已全部加载」. The host's list (pf recall) is read unfiltered.
  const rows = available ? paged.rows.filter(row => !type || memoryTypeLabel(row.type) === type) : [];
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
  // The first page's read is the list's own state; a later page's is the list end's.
  const firstPending = !first || paged.stale;

  function select(row: MemoryItem) {
    const key = memoryKey(row);
    // A pick (also of the first row, shown before any) opens the detail in place of the list on a phone (memory-view.css).
    if (active && memoryKey(active) === key) {
      setSelected(key);
      detail.current?.querySelector('h2')?.focus();
    } else {
      focusSelection.current = true;
      setSelected(key);
    }
  }
  const picked = Boolean(active && selected === memoryKey(active));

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
      {firstPending ? <MemoryNote message="正在读取记忆…" />
        : first.error !== undefined ? <MemoryNote message={first.error} error retry={paged.retry} />
          : !available ? <MemoryNote error message="无法读取此项目的记忆。" detail={listing?.unavailable} />
            : !rows.length && paged.end === 'done' ? <MemoryNote message={q || type ? '没有匹配的记忆' : '暂无记忆'} />
              : <ListEnd state={paged.end} error={paged.error} onLoad={paged.more} noun="记忆" count={paged.rows.length} read={first} />}
    </section>
    <section className="memory-detail" ref={detail} aria-label="记忆详情" data-picked={picked || undefined}>
      {/* One column (a phone): the detail replaces the list until 返回列表; a phone app's back (Android button, iPhone edge swipe) presses it. */}
      {picked && <button type="button" className="shell-button memory-detail-back" data-back-action
        onClick={() => setSelected(undefined)}><BackIcon strokeWidth={1.25} />返回列表</button>}
      {active ? <MemoryDetail key={memoryKey(active)} item={active} pair={pair} workspace={workspace} icon={Icon} {...actions} />
        : <p className="memory-detail-empty">{firstPending || paged.end === 'loading' ? '正在加载列表…' : '暂无详情'}</p>}
    </section>
  </>;
}

/**
 * The memories of one Pair (Cell·项目). With `scope` the Pair is picked within a workspace — the session's by default —
 * and a memory can be referenced only by a session of that same workspace; without it the view is global (AIHub).
 */
export function MemoryView({ blocked, icon: Icon, connectionAction, onAddWorkspace, scope, workspaceRevision, ...actions }: Actions & {
  blocked?: string; connectionAction?: ConnectionAction; scope?: DataScope;
  /** Opens the add-workspace dialog, offered when no workspace is registered yet. */
  onAddWorkspace?: () => void;
  /** The shell's workspace signal; see useScope. */
  workspaceRevision?: number;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const range = useScope(scope, 'pair', !blocked, workspaceRevision);
  const { status } = range;
  const q = search.trim();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <main className="memory-workspace" aria-labelledby="memory-heading">
    <div className="memory-content">
      <h1 id="memory-heading" ref={heading} tabIndex={-1}>记忆</h1>
      {blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState> : <>
        {/* Without a list the picker stays above the note, so another workspace can still be picked. */}
        {status.kind !== 'ready' && <ScopePicker scope={range} className="memory-scope" />}
        {status.kind !== 'ready' ? <ScopeState scope={range} configure={connectionAction} addWorkspace={onAddWorkspace} />
          : <div className="memory-columns">
          {/* One row as the work items' (owner 2026-12-02): 项目, 类型 (类型 until filtered), search in the rest. */}
          <div className="memory-filters list-toolbar" data-filters={2}>
            <ScopePicker scope={range} />
            <ChoiceSelect className="memory-type-filter" label="记忆类型" value={type} summary={type || '类型'} onChange={setType}
              groups={[{ key: 'types', choices: [{ value: '', label: '全部类型' }, ...memoryTypeChoices.map(label => ({ value: label, label }))] }]} />
            <ListSearch className="memory-search" label="搜索记忆标题或正文" value={search} onChange={setSearch} icon={<Icon name="search" />} />
          </div>
          <MemoryResults key={JSON.stringify([range.key, q])} pair={range.params} q={q} type={type} workspace={range.workspace} icon={Icon}
            {...actions} />
        </div>}
      </>}
    </div>
  </main>;
}
