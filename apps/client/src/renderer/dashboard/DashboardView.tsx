// The left rail's 「AIHub」 page (design v2, polyforge#286 dev.30; dev.31: what runs where comes from AIHub's live view):
// one AIHub of this host and everything the host's saved key for it may read, as 运行态势 / 执行 / 执行池 / 项目 /
// 模型与 harness, seen 运维视角 or 只看我的. It only reads (GET
// /api/dashboard*); every change is a jump — 「去设置 ›」, 「去答复 ›」, 「在「工单」中打开 ›」 (v2 §15 B2).
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CellRef } from '@polyforge/shared';
import type { DashboardLens, DashboardOverview, DashboardStatus, Row } from '@polyforge/shared';
import { aihubName, cellLabel } from '../aihub-label.ts';
import type { ClientState } from '../client-state.ts';
import { menuClosing } from '../details-menu.ts';
import { usePhone } from '../mobile-shell.ts';
import { FailureReason } from '../ReadFailure.tsx';
import type { SettingsPage, SettingsTarget } from '../settings/types.ts';
import { Button, EmptyState, ErrorDetail } from '../ui/index.ts';
import { ActivePage } from './ActivePage.tsx';
import type { ActiveView } from './ActivePage.tsx';
import { dashboardTabs, isDashboardStatus, lensHints, lensLabels, phoneTabs, shownLens, timeText } from './model.ts';
import type { ActiveTag, DashboardTab } from './model.ts';
import { OverviewPage } from './OverviewPage.tsx';
import { ModelsPage } from './ModelsPage.tsx';
import { GapNote, Loading, ReadError, SettingsJump, SettingsJumpContext } from './parts.tsx';
import type { SettingsJumps } from './parts.tsx';
import { PoolsPage } from './PoolsPage.tsx';
import { ProjectsPage } from './ProjectsPage.tsx';
import { DashboardReadError, dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';
import './dashboard.css';

type Props = {
  /** Why nothing can be read (the host is not signed in), with the shell's sign-in action. */
  blocked?: string; connectionAction?: { label: string; run: () => void };
  /** This host's AIHubs (the workspace index's Cells); undefined while that read runs. */
  cells?: readonly CellRef[]; cellsError?: string;
  openSettings: (page: SettingsPage, target?: SettingsTarget) => void;
  /** 「去答复 ›」: the side panel's 工单 at this work item, where the answer is given. */
  onAnswer: (wi: string) => void;
  /** 「在「工单」中打开 ›」, for a work item of a project this host maps. */
  onOpenWorkItem?: (wi: string) => void;
  /** The page's saved choices, from the shell's one UI-state store, and how to change them. */
  saved: Pick<ClientState, 'dashboardAihub' | 'dashboardTab' | 'dashboardLens'>;
  save: (patch: Partial<Pick<ClientState, 'dashboardAihub' | 'dashboardTab' | 'dashboardLens'>>) => void;
};

const cellStates: Readonly<Record<string, string>> = { invalid: '配置无效', removed: '已移除', pending: '待应用' };

/** Why this host cannot read AIHub `cell` now (v1 §5.2's global states), or undefined when it can. */
function cellProblem(cell: CellRef, name: string) {
  if (cell.builtin === 'stopped' || cell.builtin === 'failed') return '内置 AIHub 未运行。';
  if (cell.state !== 'serving' && cell.state !== 'degraded') return `${name} 当前不可用：${cellStates[cell.state] ?? cell.state}。`;
}

/** GET /api/dashboard: the overview, or the reason it is not one. */
async function readOverview(path: string, signal: AbortSignal): Promise<DashboardOverview> {
  const data = await readDashboard(path, signal) as Partial<DashboardOverview>;
  if (!data.issue && (!data.counts || typeof data.counts !== 'object' || !Array.isArray(data.attention) || !data.byProject)) {
    throw new DashboardReadError('主机返回了无效的大盘数据。');
  }
  return data as DashboardOverview;
}

const firstView: ActiveView = { status: 'running', bundle: '', grouping: 'none', filter: {}, paging: { of: '', page: 0, cursors: [undefined] } };

export function DashboardView({ blocked, connectionAction, cells, cellsError, openSettings, onAnswer, onOpenWorkItem, saved, save }: Props) {
  const hubs = useMemo(() => (cells ?? []).filter(cell => !cell.placeholder), [cells]);
  const hub = hubs.find(cell => cell.profile === saved.dashboardAihub)
    ?? hubs.find(cell => !cellProblem(cell, aihubName(cells, cell.profile))) ?? hubs[0];
  const profile = hub?.profile;
  const name = profile ? aihubName(cells, profile) : '';
  const problem = hub && cellProblem(hub, name);
  // A phone (polyforge#318, owner 12-06): 运行态势 and 我的工单 (只看我的's 执行) only, its own choice for the visit — the
  // desktop's saved page and lens stay as they are.
  const phone = usePhone();
  const [phoneTab, setPhoneTab] = useState<DashboardTab>('overview');
  const tab: DashboardTab = phone ? phoneTab : saved.dashboardTab ?? 'overview';
  const [project, setProject] = useState('');
  // Whether the key is an AIHub admin's, from this AIHub's last overview: the lens it opens on (v2 §18-Q3).
  const [me, setMe] = useState<{ profile: string; admin: boolean }>();
  const lens = phone ? 'mine' : shownLens(saved.dashboardLens, me?.profile === profile ? me?.admin : undefined);
  const [token, setToken] = useState(0);
  const readable = !blocked && profile !== undefined && !problem;
  const read = usePolledRead(readable ? dashboardPaths.overview(profile, lens ?? 'ops', project || undefined) : undefined, readOverview,
    refreshMs.overview, token);
  const answer = read.value;
  useEffect(() => { if (profile && answer?.me) setMe({ profile, admin: answer.me.admin }); }, [profile, answer]);
  // Only an answer for the lens shown counts: while the lens is not known yet the page waits for it.
  const overview = answer && !answer.issue && lens !== undefined && answer.lens === lens ? answer : undefined;
  // The project picker lists every readable project, read without a project filter (the last such list stays).
  const [names, setNames] = useState<{ profile?: string; list: string[] }>({ list: [] });
  useEffect(() => {
    if (profile && answer?.projects && !project) setNames({ profile, list: answer.projects.map(row => row.name) });
  }, [profile, answer, project]);
  const projectNames = [...new Set([...(names.profile === profile ? names.list : []), ...(project ? [project] : [])])];
  const [view, setView] = useState<ActiveView>(firstView);
  const [selected, setSelected] = useState<Row>();
  const [projectShown, setProjectShown] = useState<string>();
  const [bundles, setBundles] = useState<{ profile?: string; list: string[] }>({ list: [] });
  const onRows = useCallback((rows: readonly Row[]) => setBundles(current => {
    const known = current.profile === profile ? current.list : [];
    const found = rows.flatMap(row => row.bundle && !known.includes(row.bundle) ? [row.bundle] : []);
    return found.length || current.profile !== profile ? { profile, list: [...new Set([...known, ...found])] } : current;
  }), [profile]);
  useEffect(() => { if (overview) onRows([...overview.attention, ...overview.recent ?? []]); }, [overview, onRows]);
  // Another AIHub: its own projects, workflows and work items.
  useEffect(() => {
    setProject('');
    setSelected(undefined);
    setProjectShown(undefined);
    setView(current => ({ ...current, bundle: '', tag: undefined, filter: {} }));
  }, [profile]);
  const page = useRef<HTMLElement>(null);
  const label = useId();
  // The sidebar opens and leaves this page: opening it moves focus to the page, so the next Tab reaches its controls.
  useLayoutEffect(() => { page.current?.focus({ preventScroll: true }); }, []);
  const jumps = useMemo<SettingsJumps>(() => ({ profile, open: openSettings }), [profile, openSettings]);

  const showTab = (next: DashboardTab) => phone ? setPhoneTab(next === 'overview' ? 'overview' : 'active') : save({ dashboardTab: next });
  const showActive = (status: DashboardStatus, tag?: ActiveTag) => {
    setSelected(undefined);
    setView(current => ({ ...current, status, tag, filter: {} }));
    showTab('active');
  };
  const showModel = (model: string) => {
    setSelected(undefined);
    setView(current => ({ ...current, status: 'running', tag: undefined, filter: { model } }));
    showTab('active');
  };
  const openItem = (row: Row) => {
    setView(current => ({ ...current, status: isDashboardStatus(row.status) ? row.status : current.status, tag: undefined }));
    setSelected(row);
    showTab('active');
  };
  const chooseLens = (next: DashboardLens) => {
    setSelected(undefined);
    save({ dashboardLens: next });
  };
  const now = Date.now();

  const issue = answer?.issue;
  const state = blocked ? <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
    {blocked}</EmptyState>
    : cells === undefined ? cellsError ? <ErrorDetail>{cellsError}</ErrorDetail> : <Loading what="AIHub 列表" />
      : !hub ? <EmptyState actions={<SettingsJump jump={{ to: 'aihub' }} />}>尚未连接 AIHub。</EmptyState>
        : problem ? <EmptyState actions={<SettingsJump jump={{ to: 'aihub' }} />}>{problem}</EmptyState>
          : issue ? issue.reason === 'unavailable' ? <div className="dash-note" data-tone="error">
            <p role="alert">无法读取 {name} 的工单。</p>
            <FailureReason failure={{ reason: issue.error, detail: issue.detail }} />
            <Button size="small" onClick={read.refresh}>重试</Button>
          </div> : <EmptyState tone="alert" actions={issue.reason === 'unsupported' ? undefined
            : issue.reason === 'mineUnsupported' ? !phone && <Button onClick={() => chooseLens('ops')}>切换到运维视角</Button>
              : <SettingsJump jump={{ to: issue.reason === 'keyRejected' ? 'key' : 'aihub' }} />}>{{
            inactive: `${name} 当前不可用。`, stopped: '内置 AIHub 未运行。', keyRejected: 'AIHub 拒绝了此主机保存的密钥。',
            unsupported: '此 AIHub 版本过旧，不支持大盘。请联系 AIHub 管理员升级。',
            mineUnsupported: phone ? '此 AIHub 版本过旧，不支持「只看我的」。请在电脑或平板上用运维视角查看，或联系 AIHub 管理员升级。'
              : '此 AIHub 版本过旧，不支持「只看我的」。请切换到运维视角，或联系 AIHub 管理员升级。',
          }[issue.reason]}</EmptyState>
            : !overview ? read.error ? <ReadError error={read.error} retry={read.refresh} what={`无法读取 ${name} 的大盘`} /> : <Loading what="大盘" />
              : undefined;
  const content = overview && profile && lens && (tab === 'overview'
    ? <OverviewPage phone={phone} overview={overview} aihub={name} now={now} onActive={showActive} onItem={openItem} onAnswer={onAnswer} />
    : tab === 'active' ? <ActivePage phone={phone} profile={profile} lens={lens} project={project} overview={overview} now={now} view={view} onView={setView}
      selected={selected} onSelect={setSelected} bundles={bundles.profile === profile ? bundles.list : []} onRows={onRows}
      projectOf={name => overview.projects?.find(row => row.name === name)} onAnswer={onAnswer} onOpenWorkItem={onOpenWorkItem} token={token} />
      : tab === 'pools' ? <PoolsPage profile={profile} onMachine={machine => showActive('running', { kind: 'machine', machine })} token={token} />
        : tab === 'models' ? <ModelsPage profile={profile} lens={lens} project={project} onModel={showModel} token={token} />
        : <ProjectsPage profile={profile} aihub={name} overview={overview} selected={projectShown ?? (project || undefined)} onSelect={setProjectShown}
          onItem={openItem} token={token} />);

  const tabs = <nav className="dash-tabs" aria-label="AIHub 子页">{(phone ? phoneTabs : dashboardTabs).map(item => <button key={item.id}
    type="button" aria-current={tab === item.id ? 'page' : undefined} onClick={() => showTab(item.id)}>{item.label}</button>)}</nav>;

  return <SettingsJumpContext.Provider value={jumps}>
    <main ref={page} className="dash" aria-labelledby={label} tabIndex={-1} data-phone={phone || undefined}
      data-detail={phone && tab === 'active' && selected ? true : undefined}>
      <div className="dash-content">
        {/* The title, then the AIHub it shows: the picker names only the AIHub, 「AIHub」 being its accessible name (UI-COPY
            R1, owner 12-06); the page says it only reads by having nothing that writes. */}
        <header className="dash-head">
          {/* a phone: the sub-pages take the title's place, the title read aloud only (one row above the content) */}
          <h1 id={label} className={phone ? 'shell-visually-hidden' : undefined}>AIHub</h1>
          {phone && readable && !issue && tabs}
          {!blocked && profile && (hubs.length > 1
            ? <select className="dash-hub" aria-label="AIHub" value={profile} onChange={event => save({ dashboardAihub: event.target.value })}>
              {hubs.map(cell => <option key={cell.profile} value={cell.profile}>{cellLabel(cells, cell.profile)}
                {cellProblem(cell, '') ? '（不可用）' : ''}</option>)}</select>
            : <strong className="dash-hub">{cellLabel(cells, profile)}</strong>)}
          {phone && !blocked && hubs.length > 0 && <details className="dash-phone-menu" {...menuClosing}>
            <summary className="shell-button shell-icon-button" aria-label="更多" title="更多" aria-haspopup="menu">⋯</summary>
            <div className="shell-group-popover dash-phone-menu-popover" role="menu" aria-label="AIHub 操作">
              {readable && <button type="button" role="menuitem" className="shell-button" disabled={read.reading} onClick={event => {
                (event.currentTarget.closest('details') as HTMLDetailsElement).open = false;
                setToken(value => value + 1);
              }}>刷新</button>}
              <button type="button" role="menuitem" className="shell-button" onClick={event => {
                (event.currentTarget.closest('details') as HTMLDetailsElement).open = false;
                openSettings('cells', profile ? { cell: profile } : {});
              }}>管理 AIHub 连接</button>
              {answer?.me && <p className="shell-menu-note">以 {answer.me.displayName} 身份（{answer.me.admin ? '管理员' : '成员'}）
                {answer.me.projectScope && <> · 此密钥仅限项目 {answer.me.projectScope}</>}</p>}
              {answer && <p className="shell-menu-note">更新于 {timeText(answer.readAt)}</p>}
            </div>
          </details>}
        </header>
        {!phone && !blocked && hubs.length > 0 && <div className="dash-bar">
          <SettingsJump jump={{ to: 'aihub' }} label="管理 AIHub 连接 ›" />
          {readable && <>
            {/* 项目's own list picks the project there (R2) */}
            {tab !== 'projects' && <select className="dash-project-pick" aria-label="项目" value={project}
              onChange={event => { setProject(event.target.value); setSelected(undefined); setProjectShown(undefined); }}>
              <option value="">全部项目</option>{projectNames.map(item => <option key={item} value={item}>{item}</option>)}
            </select>}
            <div className="dash-lens" role="group" aria-label="视角">{(['ops', 'mine'] as const).map(id =>
              <button key={id} type="button" aria-pressed={lens === id} aria-description={lensHints[id]} title={lensHints[id]}
                onClick={() => chooseLens(id)}>{lensLabels[id]}</button>)}</div>
            {answer?.me && <span className="dash-me">以 {answer.me.displayName} 身份（{answer.me.admin ? '管理员' : '成员'}）
              {answer.me.projectScope && <> · 此密钥仅限项目 {answer.me.projectScope}</>}</span>}
            {answer && <span className="dash-read">更新于 {timeText(answer.readAt)}</span>}
            <Button size="small" className="dash-refresh" disabled={read.reading} onClick={() => setToken(value => value + 1)}>刷新</Button>
          </>}
        </div>}
        {readable && !issue ? <div className="dash-body">
          {!phone && tabs}
          <div className="dash-page">
            {overview && <GapNote gap={overview} retry={read.refresh} />}
            {overview && read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
            {state ?? content}
          </div>
        </div> : state}
      </div>
    </main>
  </SettingsJumpContext.Provider>;
}
