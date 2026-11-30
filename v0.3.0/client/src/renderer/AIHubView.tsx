import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { jobDetail, validProfile, validWorkItem } from '../shared/jobs-wire.ts';
import { record } from '../shared/wire.ts';
import { useClientState } from './client-state.ts';
import type { Theme } from './client-state.ts';
import { MemoryView } from './MemoryView.tsx';
import './aihub-view.css';

export const aiHubPath = '/app/aihub';
const clientPath = '/app/';
const workItemsPath = '/api/polyforge/work-items';
const permissionMessage = '当前工作站会话没有此资源的访问权限。';
const watchUnavailable = '当前无法读取执行状态。';
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });

const nav = [
  ['overview', '管理总览', 'grid'], ['queue', '全部工单', 'flow'], ['stations', '工作机', 'computer'],
  ['memory', '团队记忆', 'folder'], ['settings', '设置', 'settings'],
] as const;
type Screen = typeof nav[number][0];
type Row = { id: string; slug: string; project: string; profile: string; goal: string; status: string; bundle?: string; content?: string };
const filters = ['', '运行中', '等待答复', '排队中', '已完成'] as const;
type Filter = typeof filters[number];
const statusLabels: Record<string, string> = {
  running: '运行中', in_progress: '运行中', needs_input: '等待答复', awaiting_owner: '等待答复', parked_ask: '等待答复',
  queued: '排队中', done: '已完成', completed: '已完成', wrapped: '已完成', pending: '未开始',
  blocked: '已阻塞', paused: '已暂停', failed: '失败', skipped: '已跳过', canceled: '已取消',
};
const stepLabels: Record<string, string> = {
  build: '构建', review: '审查', sync: '同步', verify: '验证', verification: '验证', 'publish-pr': '发布 PR', merge: '合并',
};
const label = (labels: Record<string, string>, key: string) => Object.hasOwn(labels, key) ? labels[key] : key;
const statusLabel = (status: string) => label(statusLabels, status);
const stepLabel = (step: string) => label(stepLabels, step);
const titleOf = (row: Row) => row.goal || row.slug;
const numberOf = (row: Row) => row.slug.slice(row.project.length);

class ReadFailure extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function get(path: string, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetch(path, { method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
  } catch { throw new ReadFailure('无法连接当前工作站。'); }
  if (response.status === 401 || response.status === 403) throw new ReadFailure(permissionMessage, response.status);
  if (!response.ok) throw new ReadFailure(`工作站读取失败（HTTP ${response.status}）。`, response.status);
  try { return record(await response.json()); }
  catch { throw new ReadFailure('工作站返回了无效的响应。'); }
}

async function session(_key: string, signal: AbortSignal) {
  const { enabled, authenticated } = await get('/api/web-auth', signal);
  if (enabled !== true || typeof authenticated !== 'boolean') throw new ReadFailure('当前站点没有可用的工作站会话。');
  return authenticated;
}

function workItem(value: unknown): Row {
  const { id, slug, project, profile, goal, status, bundle_name, content } = record(value);
  if (!validWorkItem(id) || !validProfile(profile) || typeof project !== 'string' || !project ||
      typeof slug !== 'string' || !slug.startsWith(`${project}#`) || !/^#\d{1,19}$/.test(slug.slice(project.length)) ||
      typeof goal !== 'string' || typeof status !== 'string' || !status) {
    throw new ReadFailure('工作站返回了无效的工单。');
  }
  return { id, slug, project, profile, goal, status, bundle: typeof bundle_name === 'string' ? bundle_name : undefined,
    content: typeof content === 'string' ? content : undefined };
}

/**
 * Every registered workspace's work items. `unavailable` names the Cell·项目 pairs that could not be read: the others'
 * rows still list; with none left it is the read's failure.
 */
async function listing(path: string, signal: AbortSignal) {
  const { items, unavailable } = await get(path, signal);
  if (!Array.isArray(items) || (unavailable !== undefined && typeof unavailable !== 'string')) throw new ReadFailure('工作站返回了无效的工单列表。');
  const rows = items.map(workItem);
  if (unavailable !== undefined && !rows.length) throw new ReadFailure(unavailable || '当前无法读取工单列表。');
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new ReadFailure('工作站返回了重复的工单。');
  return { rows, ...(unavailable ? { partial: unavailable } : {}) };
}

async function item(key: string, signal: AbortSignal) {
  const [id, profile, project, slug] = JSON.parse(key) as [string, string, string, string];
  // The Cell names the read; the workstation checks the work item's project against the scope itself.
  const query = new URLSearchParams({ profile });
  const row = workItem((await get(`${workItemsPath}/${id}?${query}`, signal)).item);
  if (row.id !== id || row.profile !== profile || row.project !== project || row.slug !== slug) {
    throw new ReadFailure('工作站返回的详情与所选工单不符。');
  }
  return row;
}

const isoTime = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));

async function watch(key: string, signal: AbortSignal) {
  const [wi, profile, , slug] = JSON.parse(key) as [string, string, string, string];
  const query = new URLSearchParams({ wi, profile });
  const data = await get(`/api/polyforge/watch?${query}`, signal);
  if (data.error !== undefined || data.unavailable !== undefined) throw new ReadFailure(watchUnavailable);
  if (data.status === null) return null;
  const status = record(data.status);
  const detail = status.profile === profile && status.slug === slug && jobDetail(data, wi, profile);
  if (!detail) throw new ReadFailure('工作站返回的执行状态与所选工单不符。');
  const events = Array.isArray(status.events) ? status.events.slice(-40).flatMap(value => {
    const { at, kind, step } = record(value);
    return isoTime(at) && typeof kind === 'string' ? [{ at, kind, step: typeof step === 'string' ? step : undefined }] : [];
  }) : [];
  const replies = Array.isArray(status.replyReceipts) ? status.replyReceipts.slice(-40).flatMap(value => {
    const { step, askedAt, recordedAt, deliveredAt } = record(value);
    return typeof step === 'string' && step && isoTime(askedAt) && isoTime(recordedAt) &&
      (deliveredAt === undefined || isoTime(deliveredAt)) ? [{ step, askedAt, recordedAt, deliveredAt }] : [];
  }) : [];
  const declared = Array.isArray(status.declared_steps) ? status.declared_steps.slice(0, 200).flatMap(value => {
    const { id } = record(value);
    return typeof id === 'string' && id ? [id] : [];
  }) : [];
  const steps = new Map(declared.map(name => [name, { name, status: 'pending' }]));
  for (const step of detail.steps) steps.set(step.name, step);
  return { ...detail, steps: [...steps.values()], events, replies, updatedAt: isoTime(status.updatedAt) ? status.updatedAt : undefined };
}

type Result<T> = { value: T; error?: never } | { value?: never; error: ReadFailure };

function useRead<T>(key: string | undefined, read: (key: string, signal: AbortSignal) => Promise<T>, live = false) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; revision: number; result: Result<T> }>();
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    if (key === undefined) { setResult(undefined); return; }
    const requestKey = key;
    const controller = new AbortController();
    let timer: number | undefined;
    let busy = false;
    async function load() {
      if (busy || controller.signal.aborted) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        const value = await read(requestKey, controller.signal);
        if (!controller.signal.aborted) setResult({ key: requestKey, revision, result: { value } });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ key: requestKey, revision, result: {
          error: error instanceof ReadFailure ? error : new ReadFailure('无法读取当前工作站的数据。'),
        } });
      } finally {
        busy = false;
        if (live && !controller.signal.aborted && !document.hidden) timer = window.setTimeout(load, 15_000);
      }
    }
    function onVisible() {
      if (document.hidden) window.clearTimeout(timer);
      else void load();
    }
    if (live) {
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onVisible);
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [key, read, revision, live]);
  return { result: result && result.key === key && result.revision === revision ? result.result : undefined, refresh };
}

const icons = {
  brand: 'M12 2 3 7v10l9 5 9-5V7l-9-5ZM3 7l9 5 9-5M12 12v10M8 5l9 5',
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  flow: 'M6 7v10m0-4h9a4 4 0 0 0 4-4M3 4a3 3 0 1 0 6 0 3 3 0 1 0-6 0m0 16a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  computer: 'M3 4h18v13H3zm4 17h10m-5-4v4', folder: 'M3 6h7l2 2h9v12H3Z',
  settings: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-5 2v4', menu: 'M4 6h16M4 12h16M4 18h16',
  moon: 'M20.8 14a8.8 8.8 0 0 1-10.8-10.8A9 9 0 1 0 20.8 14Z',
  sun: 'M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10',
  clock: 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z', bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
  search: 'm15 15 5 5m-3-10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z', chat: 'M20 16H8l-4 3V5h16ZM8 9h8m-8 4h5',
  arrow: 'M4 12h15m-6-6 6 6-6 6', back: 'M20 12H5m6-6-6 6 6 6', link: 'm10 13 4-4m-6 7-1 1a3.5 3.5 0 0 1-5-5l4-4a3.5 3.5 0 0 1 5 0m2 7a3.5 3.5 0 0 0 5 0l4-4a3.5 3.5 0 0 0-5-5l-1 1',
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="hub-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

function Status({ value }: { value: string }) {
  const text = statusLabel(value);
  const tone = text === '等待答复' ? 'amber' : text === '运行中' ? 'blue' : text === '已完成' ? 'green' : 'neutral';
  return <span className="hub-pill" data-tone={tone}>{text}</span>;
}

function Card({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="hub-card">
    <header className="hub-card-head"><h2>{title}</h2>{action}</header>{children}
  </section>;
}

function Note({ children, retry, loading }: { children: ReactNode; retry?: () => void; loading?: boolean }) {
  return <div className="hub-note"><p role={retry ? 'alert' : loading ? 'status' : undefined}>{children}</p>
    {retry && <button type="button" onClick={retry}>重试</button>}
  </div>;
}

function Time({ at }: { at: string }) {
  return <time dateTime={at}>{dateTime.format(new Date(at))}</time>;
}

function Detail({ row, onBack, onExpired }: { row: Row; onBack: () => void; onExpired: () => void }) {
  const key = JSON.stringify([row.id, row.profile, row.project, row.slug]);
  const detail = useRead(key, item);
  const progress = useRead(detail.result?.value ? key : undefined, watch, true);
  const current = progress.result?.value;
  const readError = detail.result?.error ?? progress.result?.error;
  useEffect(() => { if (readError?.status === 401) onExpired(); }, [readError, onExpired]);
  const source = detail.result?.value;
  const question = current?.question;
  const ownerEvents = current?.events.filter(event => event.kind === 'owner_message');
  return <>
    <button className="hub-link hub-back" type="button" onClick={onBack}><Icon name="back" />返回全部工单</button>
    <div className="hub-page-head"><div><h1 tabIndex={-1}>{numberOf(row)} {titleOf(row)}</h1>
      <p>{row.project} · {row.profile}</p></div>
      {source && <button type="button" onClick={progress.refresh}>刷新执行状态</button>}
    </div>
    {detail.result?.error ? <div className="hub-card"><Note retry={detail.refresh}>{detail.result.error.message}</Note></div>
      : !source ? <div className="hub-card"><Note loading>正在读取工单详情…</Note></div>
        : <div className="hub-grid"><div className="hub-stack">
          <Card title="执行步骤" action={<Status value={question ? 'awaiting_owner' : current?.status ?? source.status} />}>
            {progress.result?.error ? <Note retry={progress.refresh}>{progress.result.error.message}</Note>
              : !progress.result ? <Note loading>正在读取执行状态…</Note>
                : !current?.steps.length ? <Note>暂无可读取的执行步骤。</Note>
                  : <ol className="hub-steps">{current.steps.map((step, index) => <li key={step.name}
                    aria-current={step.name === current.currentStep ? 'step' : undefined}>
                    <span>{index + 1}</span><strong>{stepLabel(step.name)}</strong><Status value={step.status} />
                  </li>)}</ol>}
          </Card>
          {source.content && <Card title="工单内容"><p className="hub-body hub-prose">{source.content}</p></Card>}
          {current && <Card title="步骤记录">{current.events.length ? <ul className="hub-events">{current.events.map(({ at, kind, step }, i) =>
            <li key={`${at}:${i}`}><Time at={at} /><span>{step && `${stepLabel(step)} · `}{kind === 'owner_message' ? '负责人消息已记录' : kind}</span></li>,
          )}</ul> : <Note>暂无步骤记录。</Note>}</Card>}
        </div><div className="hub-stack">
          {question && <Card title="等待你的答复"><div className="hub-body hub-stack"><p className="hub-prose">{question.question}</p>
            <a className="hub-link" href={`${clientPath}?${new URLSearchParams({ 'work-item': row.id })}`}
              target={/\bElectron\//.test(navigator.userAgent) ? undefined : '_blank'} rel="noopener noreferrer">在 Client App 处理 <Icon name="arrow" /></a>
          </div></Card>}
          {Boolean(current?.replies.length) && <Card title="答复回执"><div className="hub-body">
            <ul className="hub-receipt-events">{current?.replies.map(({ step, askedAt, recordedAt, deliveredAt }) => <li key={`${step}:${recordedAt}`}>
              <strong>{stepLabel(step)} · {deliveredAt ? '已投递' : '已记录，投递待确认'}</strong>
              <div>提问 <Time at={askedAt} /> · 答复 <Time at={recordedAt} />{deliveredAt && <> · 投递 <Time at={deliveredAt} /></>}</div>
            </li>)}</ul>
          </div></Card>}
          {Boolean(ownerEvents?.length) && <Card title="负责人消息记录"><div className="hub-body hub-stack">
            <p>以下记录来自当前工作站的执行事件。</p>
            <ul className="hub-receipt-events">{ownerEvents?.map(({ at, step }, i) => <li key={`${at}:${i}`}>
              {step && `${stepLabel(step)} · `}<Time at={at} />
            </li>)}</ul>
          </div></Card>}
          <Card title="工单信息"><dl className="hub-body hub-fields"><dt>项目</dt><dd>{row.project}</dd><dt>Cell</dt><dd>{row.profile}</dd>
            {source.bundle && <><dt>执行方案</dt><dd>{source.bundle}</dd></>}
            {current?.currentStep && <><dt>当前步骤</dt><dd>{stepLabel(current.currentStep)}</dd></>}
            {current?.updatedAt && <><dt>最近更新</dt><dd><Time at={current.updatedAt} /></dd></>}
          </dl></Card>
        </div></div>}
  </>;
}

function StationCard({ overview, onOpen }: { overview?: boolean; onOpen?: () => void }) {
  return <Card title={overview ? '工作机' : '当前工作站'} action={onOpen && <button className="hub-link" type="button" onClick={onOpen}>查看工作机</button>}>
    <div className="hub-row"><span className="hub-tile"><Icon name="computer" /></span>
      <span className="hub-grow"><strong>{location.host}</strong><small>当前浏览器连接</small></span>
      <span className="hub-pill" data-tone="green">会话有效</span>
    </div>
    {!overview && <p className="hub-body">工作站清单和运行状态需要独立的管理服务。此处显示当前站点的浏览器会话。</p>}
  </Card>;
}

function ProjectSelect({ value, onChange, projects, title }: {
  value: string; onChange: (project: string) => void; projects: string[]; title: string;
}) {
  return <select aria-label={title} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">全部项目</option>{projects.map(project => <option key={project}>{project}</option>)}
  </select>;
}

export function AIHubView() {
  const [screen, setScreen] = useState<Screen>('overview');
  const [project, setProject] = useState('');
  const [filter, setFilter] = useState<Filter>('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Row>();
  const [menu, setMenu] = useState(false);
  const [expired, setExpired] = useState(false);
  const [{ aihubTheme: theme }, clientStore] = useClientState();
  const setTheme = (value: Theme) => clientStore.update({ aihubTheme: value });
  // Hidden until the session check, and for a signed-in page the saved theme, are known.
  const [stateSettled, setStateSettled] = useState(false);
  const main = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  const auth = useRead('session', session, true);
  const authenticated = auth.result?.value === true;
  const sessionKnown = auth.result !== undefined;
  const canRead = authenticated && !expired;
  const queue = useRead(canRead ? workItemsPath : undefined, listing);
  const rows = queue.result?.value?.rows ?? [];
  const partial = queue.result?.value?.partial;
  const projects = [...new Set(rows.map(row => row.project))].sort((a, b) => a.localeCompare(b));
  const scope = project && projects.includes(project) ? project : '';
  const scoped = rows.filter(row => !scope || row.project === scope);
  const search = query.trim().toLocaleLowerCase();
  const visible = scoped.filter(row => (!filter || statusLabel(row.status) === filter) &&
    [row.goal, row.project, row.slug, row.id].some(text => text.toLocaleLowerCase().includes(search)));

  const screenLabel = nav.find(([id]) => id === screen)![1];
  useEffect(() => { document.title = 'AIHub · 管理控制台'; }, []);
  useEffect(() => {
    if (!menu) return;
    rail.current?.querySelector<HTMLElement>('nav [aria-current], nav button')?.focus();
    const narrow = window.matchMedia('(max-width: 700px)');
    const resize = () => { if (!narrow.matches) setMenu(false); };
    narrow.addEventListener('change', resize);
    return () => narrow.removeEventListener('change', resize);
  }, [menu]);
  useEffect(() => {
    if (!sessionKnown) return;
    if (!authenticated) { setStateSettled(true); return; }
    let current = true;
    void clientStore.load().finally(() => { if (current) setStateSettled(true); });
    return () => { current = false; };
  }, [sessionKnown, authenticated, clientStore]);
  useEffect(() => {
    if (queue.result?.error?.status === 401) setExpired(true);
  }, [queue.result]);
  useEffect(() => {
    if (moveFocus.current) {
      main.current?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
      moveFocus.current = false;
    }
  }, [screen, selected]);

  function open(to: Screen, nextFilter: Filter = '') {
    moveFocus.current = screen !== to || Boolean(selected);
    setSelected(undefined);
    setMenu(false);
    setScreen(to);
    setFilter(nextFilter);
    setQuery('');
    window.scrollTo(0, 0);
  }
  function openItem(row: Row) {
    moveFocus.current = true;
    setSelected(row);
    setScreen('queue');
    window.scrollTo(0, 0);
  }
  function changeProject(next: string) { setProject(next); setSelected(undefined); }
  function closeMenu() {
    setMenu(false);
    requestAnimationFrame(() => menuButton.current?.focus());
  }
  const retryAuth = () => { setExpired(false); setSelected(undefined); auth.refresh(); };
  const queueNote = !queue.result ? <Note loading>正在读取工单…</Note>
    : queue.result.error ? <Note retry={queue.refresh}>{queue.result.error.message}</Note> : undefined;
  const partialNote = partial && <div className="hub-card"><Note retry={queue.refresh}>{partial}</Note></div>;
  const queueAction = <button className="hub-link" type="button" onClick={() => open('queue')}>打开队列</button>;
  const stats = [['正在执行', '运行中', 'flow', 'blue'], ['等待答复', '等待答复', 'bell', 'amber'], ['等待认领', '排队中', 'clock', 'neutral']] as const;
  const waiting = scoped.filter(row => statusLabel(row.status) === '等待答复');

  function jobRow(row: Row, attention = false) {
    return <button key={row.id} type="button" className="hub-row hub-job-row" onClick={() => openItem(row)}>
      {attention ? <span className="hub-tile" data-tone="amber"><Icon name="bell" /></span> : <span className="hub-number">{numberOf(row)}</span>}
      <span className="hub-grow"><strong>{attention && `${numberOf(row)} `}{titleOf(row)}</strong><small>{row.project}</small></span>
      <Status value={row.status} />
    </button>;
  }

  const heading = selected && canRead ? undefined : <div className="hub-page-head"><div><h1 tabIndex={-1}>{screenLabel}</h1>
    {screen === 'overview' && <p>查看当前授权范围内的执行队列、待答工单和工作站会话。</p>}
    {screen === 'queue' && <p>按项目、状态或编号查看执行进度。</p>}
    {screen === 'settings' && <p>查看管理台的权限范围和显示偏好。</p>}
  </div>{screen === 'overview' && canRead && <button className="hub-primary" type="button" onClick={() => open('queue')}>
    <Icon name="flow" />查看全部工单</button>}
    {screen === 'queue' && canRead && <button type="button" onClick={queue.refresh}>刷新列表</button>}
  </div>;

  return <div className="aihub" data-theme={theme} data-state-pending={!stateSettled || undefined} onKeyDown={event => { if (event.key === 'Escape' && menu) closeMenu(); }}>
    <aside ref={rail} className="hub-rail" data-open={menu || undefined} aria-label="产品导航" id="hub-rail">
      <div className="hub-brand"><span><Icon name="brand" /></span><div>AIHub<small>管理控制台</small></div></div>
      <label className="hub-scope"><Icon name="folder" /><span><small>管理视图</small>
        <ProjectSelect title="管理视图项目" value={scope} projects={projects} onChange={next => { changeProject(next); open('overview'); }} />
      </span></label>
      <nav aria-label="主要导航">{nav.filter(([id]) => id !== 'settings').map(([id, text, icon]) =>
        <button key={id} type="button" aria-current={screen === id ? 'page' : undefined} onClick={() => open(id)}><Icon name={icon} />{text}</button>,
      )}</nav>
      <div className="hub-rail-foot">
        <button type="button" aria-current={screen === 'settings' ? 'page' : undefined} onClick={() => open('settings')}><Icon name="settings" />设置</button>
        <a href={clientPath}><Icon name="chat" />打开 Client App<Icon name="arrow" /></a>
      </div>
    </aside>
    {menu && <button className="hub-backdrop" type="button" onClick={closeMenu} aria-label="关闭导航" />}
    <div className="hub-main" inert={menu}>
      <header className="hub-top">
        <button ref={menuButton} className="hub-menu" type="button" aria-label="打开导航" aria-expanded={menu} aria-controls="hub-rail" onClick={() => setMenu(true)}>
          <Icon name="menu" />
        </button>
        <nav aria-label="面包屑">AIHub <span aria-hidden="true">/</span> <strong aria-current="page">{selected && canRead ? '工单详情' : screenLabel}</strong></nav>
        <span className="hub-session">{canRead ? '工作站会话' : '需工作站授权'}</span>
        <button type="button" className="hub-theme" aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}><Icon name={theme === 'light' ? 'moon' : 'sun'} /></button>
      </header>
      {screen === 'memory' && canRead ? <div className="hub-content hub-memory"><MemoryView icon={Icon} onBack={() => open('overview')} /></div>
        : <main className="hub-content" ref={main}>
          {heading}
          {!canRead && screen !== 'settings' ? <div className="hub-card">
            {auth.result?.error ? <Note retry={retryAuth}>{auth.result.error.message}</Note>
              : !auth.result && !expired ? <Note loading>正在检查工作站登录状态…</Note>
                : <div className="hub-body hub-stack"><p role="status">请在同源 Client App 登录工作站，再返回管理台读取授权数据。</p>
                  <div className="hub-actions"><a className="hub-link" href={clientPath}>打开 Client App 登录</a>
                    <button type="button" onClick={retryAuth}>重新检查会话</button></div>
                </div>}
          </div> : null}
          {canRead && screen === 'overview' && <>
            {partialNote}
            <div className="hub-stats">{stats.map(([text, value, icon, tone]) => <button key={value} type="button" onClick={() => open('queue', value)}>
              <span className="hub-tile" data-tone={tone}><Icon name={icon} /></span><span><strong>{queue.result?.value
                ? scoped.filter(row => statusLabel(row.status) === value).length : '—'}</strong><small>{text}</small></span>
            </button>)}</div>
            <div className="hub-grid"><div className="hub-stack">
              <Card title="近期工单" action={queueAction}>{queueNote ?? (scoped.length ? scoped.slice(0, 5).map(row => jobRow(row)) : <Note>当前项目暂无工单。</Note>)}</Card>
              <StationCard overview onOpen={() => open('stations')} />
            </div><div className="hub-stack">
              <Card title="等待处理的工单">{queueNote ? <Note>工单列表暂未就绪。</Note> : waiting.length
                ? waiting.slice(0, 5).map(row => jobRow(row, true)) : <Note>当前项目暂无待答工单。</Note>}</Card>
              <Card title="项目分布">{projects.length ? projects.map(name => <button className="hub-row" key={name} type="button"
                onClick={() => { changeProject(name); open('queue'); }}>
                <span className="hub-tile"><Icon name="folder" /></span><span className="hub-grow"><strong>{name}</strong>
                  <small>{rows.filter(row => row.project === name).length} 张工单</small></span><Icon name="arrow" />
              </button>) : <Note>暂无可显示的项目。</Note>}</Card>
            </div></div>
          </>}
          {canRead && screen === 'queue' && (selected ? <Detail key={selected.id} row={selected} onExpired={() => setExpired(true)}
            onBack={() => { moveFocus.current = true; setSelected(undefined); window.scrollTo(0, 0); }} /> : <>
            {partialNote}
            <div className="hub-toolbar">
              <label className="hub-search"><Icon name="search" /><input type="search" aria-label="搜索工单、项目或编号" placeholder="搜索工单、项目或编号"
                value={query} onChange={event => setQuery(event.target.value)} /></label>
              <ProjectSelect title="按项目筛选工单" value={scope} projects={projects} onChange={changeProject} />
              <div className="hub-filters" role="group" aria-label="工单状态">{filters.map(value => <button key={value} type="button"
                aria-pressed={filter === value} onClick={() => setFilter(value)}>{value || '全部'}</button>)}</div>
            </div>
            <section className="hub-card hub-table">{queueNote ?? <table aria-label="工单队列"><thead><tr>
              {['工单', '项目', '状态', 'Cell', '执行方案'].map(column => <th key={column} scope="col">{column}</th>)}
            </tr></thead><tbody>{visible.length ? visible.map(row => <tr key={row.id}>
              <td><button className="hub-link" type="button" onClick={() => openItem(row)}><span className="hub-number">{numberOf(row)}</span>{titleOf(row)}</button></td>
              <td data-label="项目">{row.project}</td><td data-label="状态"><Status value={row.status} /></td>
              <td data-label="Cell">{row.profile}</td><td data-label="执行方案">{row.bundle || '—'}</td>
            </tr>) : <tr><td colSpan={5}><Note>没有符合当前条件的工单。</Note></td></tr>}</tbody></table>}</section>
          </>)}
          {canRead && screen === 'stations' && <StationCard />}
          {screen === 'settings' && <Card title="管理台偏好"><dl className="hub-body hub-fields">
            <dt>工作站</dt><dd>{location.host}</dd><dt>授权</dt><dd>同源工作站会话 · 已添加工作空间的全部 Cell · 项目</dd>
            <dt>显示范围</dt><dd>{scope || '全部已授权项目'}</dd><dt>主题</dt><dd><select aria-label="主题" value={theme}
              onChange={event => setTheme(event.target.value === 'dark' ? 'dark' : 'light')}>
              <option value="light">浅色</option><option value="dark">深色</option>
            </select></dd>
          </dl></Card>}
        </main>}
    </div>
  </div>;
}
