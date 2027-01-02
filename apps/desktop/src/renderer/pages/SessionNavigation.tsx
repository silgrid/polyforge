import { Fragment, useContext, useEffect, useState } from 'react';
import type { ComponentProps, CSSProperties, ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { useRefreshAsk } from '../refresh-ask.tsx';
import { SettingsVersionPopover } from '../settings/SettingsVersionPopover.tsx';
import { automationRailBadge, automationRailLabel } from '@polyforge/ui/automation/status';
import type { AutomationRailBadge } from '@polyforge/ui/automation/status';
import { PortsButton, PortsPopover } from '@polyforge/ui/files/shell';
import { RailMenu } from '@polyforge/ui/kit/components';
import { agentsKey, agentsLabel, deletedKey, directoryKey, directoryLabel, groupKey, isPinned, startedDoneLimit, workspaceKey, workspaceProjectLabel } from '@polyforge/ui/session/model';
import type { AgentGroup, StartedGroup } from '@polyforge/ui/session/model';
import { AgentSessions } from '@polyforge/ui/session/pane';
import { NewSession } from '../NewSession.tsx';
import { RailFlyout } from '../RailFlyout.tsx';
import { BackIcon } from '@polyforge/ui/kit/components';
import { FeedbackContext, isCustom } from '@polyforge/ui/kit/browser';
import brandMark from '../pwa/favicon.svg';
import { HostUpdateDot } from '../NativeHostUpdateCard.tsx';
import { ListedSession } from './ListedSession.tsx';
import { Icon } from './ShellIcon.tsx';
import { type useDesktop, workspaceTags } from '../useDesktop.tsx';

type FlyoutHost = { name: 'workspaces' | 'general'; close: () => void };
type RailPopup = { kind: 'agent' | 'started'; id: string; anchor: HTMLElement; flyout?: FlyoutHost };

const agentTotal = (group: AgentGroup) => group.duty.length + group.live.length + group.recentTotal;

function agentSummaryText(group: AgentGroup) {
  const parts = [
    group.duty.length > 0 && `${group.duty.length} 个值守`,
    group.live.length > 0 && `${group.live.length} 运行中`,
    group.recentTotal > 0 && `${group.recentTotal} 已完成`,
  ].filter(Boolean);
  return parts.join(' · ') || `${agentTotal(group)} 个会话`;
}

function startedSummaryText(group: StartedGroup) {
  const parts = [
    group.live.length > 0 && `${group.live.length} 运行中`,
    group.done.length > 0 && `${group.done.length} 已完成`,
  ].filter(Boolean);
  return parts.join(' · ');
}

function RailSessionPopup({
  popup,
  agentGroup,
  startedGroup,
  startedParent,
  state,
  onClear,
}: {
  popup: RailPopup;
  agentGroup?: AgentGroup;
  startedGroup?: StartedGroup;
  startedParent?: Session;
  state: ReturnType<typeof useDesktop>;
  onClear: () => void;
}) {
  const { phone, registered, activity, showDashboard } = state;
  const closeAll = () => {
    onClear();
    popup.flyout?.close();
  };
  const onClose = (how: 'escape' | 'outside' | 'button') => {
    if (how === 'escape' || how === 'button') popup.anchor.focus({ preventScroll: true });
    onClear();
  };
  if (popup.kind === 'agent' && agentGroup) {
    const total = agentTotal(agentGroup);
    return <AgentSessions
      key={`agent:${agentGroup.id}`}
      title={agentGroup.name}
      ariaLabel={`${agentGroup.name}的会话`}
      summary={agentSummaryText(agentGroup)}
      leading={
        <span
          className="rail-agent-face"
          data-face={[...agentGroup.name][0]}
          data-own={isCustom(agentGroup) || undefined}
          aria-hidden="true"
        />
      }
      sections={[
        { label: '值守', rows: agentGroup.duty },
        { label: '运行中', rows: agentGroup.live },
        { label: '最近', rows: agentGroup.recent, separatePins: true },
      ]}
      more={agentGroup.recentTotal > agentGroup.recent.length ? {
        label: '更多',
        note: `去大盘看全部 ${total} 条 ›`,
        onClick: () => {
          closeAll();
          showDashboard(agentGroup.id);
        },
      } : undefined}
      anchor={popup.anchor}
      phone={phone}
      closeIcon={<Icon name="close" />}
      renderRow={row => <ListedSession state={state} row={row} place={workspaceProjectLabel(row, registered)}
        activity={activity(row.id)} showDuty={false} withTime onOpened={closeAll} />}
      onClose={onClose}
    />;
  }
  if (popup.kind === 'started' && startedGroup && startedParent) {
    return <AgentSessions
      key={`started:${startedGroup.id}`}
      title={startedParent.title}
      ariaLabel={`${startedParent.title}的子代理`}
      summary={startedSummaryText(startedGroup)}
      sections={[
        { label: '运行中', rows: startedGroup.live },
        { label: '已完成', rows: startedGroup.done, limit: startedDoneLimit },
      ]}
      anchor={popup.anchor}
      phone={phone}
      closeIcon={<Icon name="close" />}
      renderRow={row => <ListedSession state={state} row={row} place={row.agent?.name}
        activity={activity(row.id)} showDuty={false} withTime onOpened={closeAll} />}
      onClose={onClose}
    />;
  }
  return null;
}

function AutomationBadge({ badge }: { badge?: AutomationRailBadge }) {
  if (!badge) return null;
  if (badge.kind === 'dot') return <span className="shell-rail-dot" aria-hidden="true" />;
  return <span className="shell-rail-count" aria-hidden="true">{badge.text}</span>;
}

function PageLink({ icon, label, name, badge, current, onOpen }: {
  icon: ComponentProps<typeof Icon>['name']; label: string; name?: string; badge?: ReactNode; current: boolean; onOpen: () => void;
}) {
  return <button className="shell-button" aria-label={name} aria-current={current ? 'page' : undefined} onClick={onOpen}>
    <Icon name={icon} /><span className="shell-rail-label">{label}</span>{badge}</button>;
}

function AbilityLinks({ state }: { state: ReturnType<typeof useDesktop> }) {
  const status = state.automations.status;
  return <>
    <PageLink icon="book" label="技能" current={state.skillsOpen} onOpen={state.showSkills} />
    <PageLink icon="agent" label={agentsLabel} current={state.agentsOpen} onOpen={state.showAgents} />
    <PageLink icon="flow" label="工作流" current={state.workflowsOpen} onOpen={state.showWorkflows} />
    <PageLink icon="bolt" label="自动化" name={automationRailLabel(status)}
      badge={<AutomationBadge badge={automationRailBadge(status)} />}
      current={state.automationsOpen} onOpen={() => state.automations.open()} />
  </>;
}

function AbilitiesSection({ state, open, pages }: {
  state: ReturnType<typeof useDesktop>; open: boolean; pages: ReactNode;
}) {
  const badge = !open && <AutomationBadge badge={automationRailBadge(state.automations.status)} />;
  return <section className="shell-fold-section shell-polyforge-card" aria-label="能力">
    {!state.phone && <div className="shell-projects-heading"><button type="button" className="shell-button shell-section-toggle"
      aria-expanded={open} onClick={() => state.clientStore.update({ abilitiesFolded: open })}>
      <Icon name={open ? 'chevron' : 'arrow'} /><span>能力</span>{badge}</button></div>}
    {(state.phone || open) && <div className="shell-rail-links">{pages}</div>}
  </section>;
}

export function SessionNavigation({ state, hostUpdate, updateMark }: {
  state: ReturnType<typeof useDesktop>; hostUpdate?: ReactNode; updateMark?: string;
}) {
  const { restoring, layout, filter, setFilter, erasure, setShowArchived, phone, clientState, clientStore,
    generalExpanded, setGeneralExpanded, workspacesExpanded, setWorkspacesExpanded, showFilter, setShowFilter, listError,
    mobileNav, filterInput, connection, loadWorkspaces, onConversationPage, memoryOpen, workItemsOpen,
    aihubOpen, railFolded, foldRail, railTitle, workspaceState, workspaceIndex, removedWorkspaceTitle, root,
    sessionPlace, filteredCount, agedCount, term, railActivity, railPlace,
    archivedGroups, archivedCount, archiveOpen, directoryRows, deletedRows, generalRows, agentRows, dutyRows,
    agentGroups, startedGroups, workspaceGroups, openGroup, agentsExpanded,
    generalOpen, workspacesOpen, abilitiesOpen, deletedOpen, shownCount, workstationSettings, debugVersions, sessionTitle, all,
    canCreate, openWorkspaceAdd, configureWorkspace, openSettings, showMemory, showWorkItems,
    showDashboard, showPreview, setPreviewOrigin, webTabs, openWebTab, toggleGroup, pulledRefresh, listPull,
    terminalButton, terminalOpen, toggleTerminal, desktopFiles } = state;
  const feedback = useContext(FeedbackContext);
  const { askRefresh, refreshDialog } = useRefreshAsk();
  const [openPopup, setOpenPopup] = useState<RailPopup>();
  const activeAgentGroup = openPopup?.kind === 'agent' ? agentGroups.find(group => group.id === openPopup.id) : undefined;
  const activeStartedGroup = openPopup?.kind === 'started' ? startedGroups.get(openPopup.id) : undefined;
  const activeStartedParent = activeStartedGroup ? all.find(row => row.id === activeStartedGroup.id) : undefined;
  useEffect(() => {
    if (openPopup?.kind === 'agent' && !activeAgentGroup) setOpenPopup(undefined);
    if (openPopup?.kind === 'started' && (!activeStartedGroup || !activeStartedParent)) setOpenPopup(undefined);
  }, [openPopup, activeAgentGroup, activeStartedGroup, activeStartedParent]);
  useEffect(() => {
    if (phone && !mobileNav && openPopup) setOpenPopup(undefined);
  }, [phone, mobileNav, openPopup]);
  const totalAgentRunning = agentGroups.reduce((sum, group) => sum + group.running, 0);
  const anyAgentAwaiting = agentGroups.some(group => group.awaiting);
  const foldLabel = railFolded ? `展开侧栏${updateMark ? `，${updateMark}` : ''}` : '收起侧栏';
  function togglePopup(kind: RailPopup['kind'], id: string, anchor: HTMLElement, flyout?: FlyoutHost) {
    setOpenPopup(current => {
      if (current?.kind === kind && current.id === id && current.anchor === anchor) return undefined;
      return { kind, id, anchor, flyout };
    });
  }
  function renderSessionRows(rows: Session[], flyout?: FlyoutHost): ReactNode {
    return rows.map((row, at) => {
      const group = startedGroups.get(row.id);
      return <Fragment key={row.id}>
        {at > 0 && isPinned(rows[at - 1]) && !isPinned(row) && <hr className="shell-pins-line" />}
        <ListedSession state={state} row={row} place={railPlace(row)} activity={railActivity(row.id)}
          started={group && {
            group,
            open: openPopup?.kind === 'started' && openPopup.id === row.id,
            onToggle: anchor => togglePopup('started', row.id, anchor, flyout),
            onClose: () => setOpenPopup(undefined),
          }} />
      </Fragment>;
    });
  }
  function renderAgentRow(group: AgentGroup, flyout?: FlyoutHost): ReactNode {
    const active = onConversationPage && sessionPlace?.agent?.id === group.id;
    const expanded = openPopup?.kind === 'agent' && openPopup.id === group.id;
    return <div key={group.id} className="shell-session-item" data-current={active || undefined}>
      <button type="button" className="shell-button rail-agent-row" data-rail-agent={group.id}
        aria-haspopup="dialog" aria-expanded={expanded} aria-current={active ? 'true' : undefined}
        onClick={event => togglePopup('agent', group.id, event.currentTarget, flyout)}>
        <span className="rail-agent-face" data-face={[...group.name][0]} data-own={isCustom(group) || undefined} aria-hidden="true" />
        <span className="rail-agent-name">{group.name}</span>
        {group.onDuty && <span className="pf-tag rail-agent-duty" data-tone="blue">值守</span>}
        {group.awaiting && <span className="rail-agent-dot" title="有会话等你答复" aria-label="有会话等你答复" />}
        {group.running > 0 && <small className="rail-agent-running">{group.running} 运行中</small>}
      </button>
    </div>;
  }
  function renderAgentGroups(flyout?: FlyoutHost): ReactNode {
    const duties = agentGroups.filter(group => group.onDuty);
    const regular = agentGroups.filter(group => !group.onDuty);
    return <>
      {duties.map(group => renderAgentRow(group, flyout))}
      {duties.length > 0 && regular.length > 0 && <hr className="shell-pins-line" />}
      {regular.map(group => renderAgentRow(group, flyout))}
      {!agentGroups.length && <p className="shell-list-note shell-group-empty">还没有智能体的会话。点工作空间的加号就能开一个。</p>}
    </>;
  }

  const topLinks = [
    { icon: 'grid', label: '大盘', name: '大盘', current: aihubOpen, onOpen: () => showDashboard() },
    { icon: 'jobs', label: '工单', name: '工单入口', current: workItemsOpen, onOpen: showWorkItems },
    { icon: 'folder', label: '记忆', name: '记忆', current: memoryOpen, onOpen: showMemory },
  ] as const;
  const abilityPages = <AbilityLinks state={state} />;
  const workspaceTools = (withFiles = false) => <>
    <button className="shell-button shell-icon-button shell-filter-toggle" aria-label="筛选会话" aria-expanded={showFilter} disabled={!connection}
      onClick={() => { if (showFilter) setFilter(''); setShowFilter(!showFilter); }}><Icon name="search" /></button>
    {withFiles && !phone && <button ref={desktopFiles.railButton} type="button" className="shell-button shell-icon-button"
      aria-label="文件" title="文件" aria-haspopup="dialog" aria-expanded={desktopFiles.treeOpen}
      onClick={event => desktopFiles.toggleTree(event.currentTarget)}><Icon name="folder" /></button>}
    <button className="shell-button shell-icon-button" aria-label="添加工作空间" title="添加工作空间" disabled={!connection}
      onClick={() => openWorkspaceAdd()}><Icon name="plus" /></button>
  </>;
  const filterField = <label className="shell-filter"><Icon name="search" /><input ref={filterInput} aria-label="筛选会话" placeholder="筛选会话"
    value={filter} onChange={event => setFilter(event.target.value)} disabled={!connection} /></label>;
  const agentsBadge = !term && !agentsExpanded && (totalAgentRunning > 0 || anyAgentAwaiting)
    ? <span className="rail-group-live">
      {anyAgentAwaiting && <span className="rail-agent-dot" title="有会话等你答复" aria-label="有会话等你答复" />}
      {totalAgentRunning > 0 && <small className="rail-agent-running">{totalAgentRunning} 运行中</small>}
    </span>
    : <small className="shell-group-count">{term ? agentRows.length + dutyRows.length : agentGroups.length}</small>;
  const workspaceGroupsView = (flyout?: FlyoutHost) => <section className="shell-workspace-groups" aria-label="工作空间">
    {connection && (!term || agentRows.length + dutyRows.length > 0) && <section className="shell-directory shell-workspace shell-agents-group">
      <div className="shell-directory-head">
        <button type="button" className="shell-button shell-directory-toggle" aria-expanded={agentsExpanded}
          data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === agentsKey}
          onClick={() => { if (!term) clientStore.update({ agentsFolded: agentsExpanded }); }}>
          <Icon name="agent" /><span className="shell-workspace-label"><span className="shell-workspace-name">{agentsLabel}</span>
            {!phone && <small className="shell-workspace-tags">智能体的会话都在这里</small>}</span>
          {agentsBadge}
        </button>
      </div>
      {agentsExpanded && <div className="shell-directory-rows">{term ? <>
        {renderSessionRows(dutyRows, flyout)}
        {dutyRows.length > 0 && agentRows.length > 0 && <hr className="shell-pins-line" />}
        {renderSessionRows(agentRows, flyout)}
      </> : renderAgentGroups(flyout)}</div>}
    </section>}
    {workspaceGroups.map(({ path, rows, workspace }) => {
      const key = workspaceKey(path);
      const expanded = Boolean(term) || key === openGroup;
      const name = workspace?.name ?? directoryLabel(path);
      return <section className="shell-directory shell-workspace" key={key}>
        <div className="shell-directory-head">
          <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
            data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === key} title={path} onClick={() => toggleGroup(key)}>
            <Icon name="folder" /><span className="shell-workspace-label"><span className="shell-workspace-name">{name}</span>
              <small className="shell-workspace-tags">{workspaceTags(workspace, workspaceIndex)}</small></span>
            <small className="shell-group-count">{rows.length}</small>
          </button>
          {workspace && !phone && <RailMenu icon={Icon} label={`${name} 工作空间菜单`} items={[
            { label: '重命名', run: () => openSettings('workspaces', { workspace: path, focus: 'name' }) },
            { label: '配置项目', run: () => configureWorkspace(path) },
            { label: '重新初始化', run: () => openSettings('workspaces', { workspace: path, section: 'maintenance' }) },
            { label: '停用', run: () => openSettings('workspaces', { workspace: path, focus: 'enabled' }) },
          ]} />}
          <NewSession state={state} pane={layout.selected} cwd={path} onChosen={flyout?.close}>{start => <button className="shell-button shell-icon-button"
            aria-label={`在 ${name} 新建会话`} aria-haspopup="menu" disabled={!canCreate} onClick={start}><Icon name="plus" /></button>}</NewSession>
        </div>
        {expanded && <div className="shell-directory-rows">{rows.length ? renderSessionRows(rows, flyout)
          : <p className="shell-list-note shell-group-empty">暂无会话</p>}</div>}
  </section>;
    })}
    {connection && !term && !workspaceGroups.length && workspaceIndex &&
      <p className="shell-list-note shell-group-empty">暂无工作空间</p>}
  </section>;
  const generalNew = (close?: () => void) => <NewSession state={state} pane={layout.selected} cwd={root} onChosen={close}>{start => <button className="shell-button shell-icon-button"
    aria-label="新建对话" title="在主机根目录中创建会话" aria-haspopup="menu" disabled={!canCreate} onClick={start}><Icon name="plus" /></button>}</NewSession>;
  const generalRowsView = (flyout?: FlyoutHost) => <div className="shell-directory-rows shell-general-rows">
    {renderSessionRows(generalRows, flyout)}
    {connection && !term && !generalRows.length && <p className="shell-list-note shell-group-empty">暂无对话</p>}
  </div>;
  return <aside id="session-navigation" className={`shell-rail ${mobileNav ? 'is-open' : ''}`} aria-label="会话导航">
      <div className="shell-brand">{connection
        ? <SettingsVersionPopover
          clientVersion={debugVersions.client}
          hostVersion={workstationSettings.bundleVersion}
          trigger={{ className: 'shell-brand-button',
            label: workstationSettings.bundleVersion ? `Bundle 版本 ${workstationSettings.bundleVersion}` : 'Bundle 版本',
            title: railTitle(workstationSettings.bundleVersion ? `Polyforge ${workstationSettings.bundleVersion}` : 'Polyforge'),
            children: <><img className="shell-brand-mark" src={brandMark} alt="" draggable={false} />
              <div className="shell-brand-text">Polyforge{workstationSettings.bundleVersion &&
                <small className="shell-brand-version">{workstationSettings.bundleVersion}</small>}</div></> }} />
        : <><img className="shell-brand-mark" src={brandMark} alt="" draggable={false} /><div>Polyforge</div></>}
        {phone && <button type="button" className="shell-button shell-icon-button shell-brand-refresh" aria-label="刷新页面" title="刷新页面"
          onClick={() => void askRefresh()}><Icon name="refresh" /></button>}</div>
      {refreshDialog}
      {railFolded && <div className="shell-fold-strip">
        {topLinks.map(link => <button key={link.name} type="button" className="shell-button shell-icon-button"
          aria-label={link.name} title={link.label} aria-current={link.current ? 'page' : undefined}
          onClick={link.onOpen}><Icon name={link.icon} /></button>)}
        <RailFlyout label="能力" icon={<Icon name="book" />} description={automationRailLabel(state.automations.status)}
          badge={<AutomationBadge badge={automationRailBadge(state.automations.status)} />}>{close => <>
          <div className="shell-flyout-head"><span>能力</span></div>
          <div className="shell-rail-links" onClick={close}>{abilityPages}</div></>}</RailFlyout>
        <RailFlyout label="工作空间" icon={<Icon name="workspace" />} hold={openPopup?.flyout?.name === 'workspaces'}>{close => <>
          <div className="shell-flyout-head"><span>工作空间</span>{workspaceTools()}</div>
          {showFilter && filterField}
          <div className="shell-flyout-list">{workspaceGroupsView({ name: 'workspaces', close })}</div></>}</RailFlyout>
        {!phone && <button ref={desktopFiles.foldButton} type="button" className="shell-button shell-icon-button"
          aria-label="文件" title="文件" aria-haspopup="dialog" aria-expanded={desktopFiles.treeOpen}
          onClick={event => desktopFiles.toggleTree(event.currentTarget)}><Icon name="folder" /></button>}
        <RailFlyout label="对话" icon={<Icon name="session" />} hold={openPopup?.flyout?.name === 'general'}>{close => <>
          <div className="shell-flyout-head"><span>对话</span>{generalNew(close)}</div>
          <div className="shell-flyout-list">{generalRowsView({ name: 'general', close })}</div></>}</RailFlyout>
      </div>}
      <div className="shell-rail-links shell-rail-top-links">
        {topLinks.map(link => <PageLink key={link.name} icon={link.icon} label={link.label}
          name={link.name !== link.label ? link.name : undefined} current={link.current} onOpen={link.onOpen} />)}
      </div>
      <AbilitiesSection state={state} open={abilitiesOpen} pages={abilityPages} />
      <div className="shell-projects-heading">
        <button type="button" className="shell-button shell-section-toggle" aria-expanded={workspacesOpen}
          onClick={() => setWorkspacesExpanded(!workspacesExpanded)}><Icon name={workspacesOpen ? 'chevron' : 'arrow'} /><span>工作空间</span></button>
        {workspaceTools(true)}
      </div>
      {showFilter && !railFolded && filterField}
      <div className="shell-session-list" aria-label="会话列表" {...listPull.handlers}>
        <div className="shell-list-main">
        <div className="shell-pull" aria-hidden="true" data-refreshing={pulledRefresh || undefined}
          style={{ '--pull': pulledRefresh ? 1 : listPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{pulledRefresh ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>
        <span className="shell-visually-hidden" role="status">{pulledRefresh ? '正在刷新会话列表' : ''}</span>
        {listError && <p className="shell-list-note" role="alert">{listError}</p>}
        {workspaceState?.error && <div className="shell-list-note" role="alert">无法读取工作空间：{workspaceState.error}
          <button type="button" className="shell-button shell-inline-action" disabled={workspaceState.loading}
            onClick={() => connection && void loadWorkspaces(connection.key)}>重试</button></div>}
        {archiveOpen ? <section className="shell-archive" aria-label="已归档的会话">
          <div className="shell-archive-head">
            <button type="button" className="shell-button" onClick={() => setShowArchived(false)}><BackIcon strokeWidth={1.25} />返回</button>
            <h2 className="shell-section-heading">已归档 {archivedCount}</h2>
          </div>
          {archivedGroups.map(({ key, label, rows }) => <section key={key} className="shell-archive-group" aria-label={label}>
            <h3 className="shell-section-heading">{label}</h3>
            <div className="shell-directory-rows">{renderSessionRows(rows)}</div>
          </section>)}
          {!archivedGroups.length && <p className="shell-list-note">没有匹配的已归档会话</p>}
        </section> : <>
        {workspacesOpen && workspaceGroupsView()}
        <section className="shell-directory shell-general-group">
          <div className="shell-directory-head">
            <button className="shell-button shell-directory-toggle" aria-expanded={generalOpen}
              onClick={() => setGeneralExpanded(!generalExpanded)}><Icon name={generalOpen ? 'chevron' : 'arrow'} /><span>对话</span></button>
            {generalNew()}
          </div>
          {generalOpen && generalRowsView()}
        </section>
        {directoryRows.size > 0 && <section className="shell-directory-section" aria-label="未初始化目录">
          <h2 className="shell-section-heading">未初始化目录</h2>
          {[...directoryRows].map(([cwd, rows]) => {
            const key = directoryKey(cwd);
            const expanded = Boolean(term) || key === openGroup;
            return <section className="shell-directory" key={key}>
              <div className="shell-directory-head">
                <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
                  data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === key} title={cwd} onClick={() => toggleGroup(key)}>
                  <span>{directoryLabel(cwd)}</span><small className="shell-group-count">{rows.length}</small>
                </button>
                <button className="shell-button shell-icon-button" aria-label={`将 ${cwd} 添加为工作空间`}
                  title="添加为工作空间" disabled={!connection} onClick={() => openWorkspaceAdd(cwd)}>
                  <Icon name="workspace" /></button>
              </div>
              {expanded && <div className="shell-directory-rows">{renderSessionRows(rows)}</div>}
            </section>;
          })}
        </section>}
        {!shownCount && !workspaceGroups.length && (term || !connection) && <p className="shell-list-note">{connection ? '没有匹配的会话'
          : restoring ? '正在连接主机…' : '未连接主机'}</p>}
        </>}
        </div>
        {!archiveOpen && (deletedRows.size > 0 || (connection && (filteredCount > 0 || agedCount > 0))) && <div className="shell-list-foot">
        {deletedRows.size > 0 && <section className="shell-directory-section shell-deleted-section" aria-label={removedWorkspaceTitle}>
          <div className="shell-projects-heading">
            <button type="button" className="shell-button shell-section-toggle" aria-expanded={deletedOpen}
              onClick={() => clientStore.update({ deletedWorkspacesFolded: !clientState.deletedWorkspacesFolded })}><Icon name={deletedOpen ? 'chevron' : 'arrow'} /><span>{removedWorkspaceTitle}</span></button>
          </div>
          {deletedOpen && [...deletedRows].map(([name, rows]) => {
            const key = deletedKey(name);
            const expanded = Boolean(term) || key === openGroup;
            return <section className="shell-directory" key={key}>
              <div className="shell-directory-head">
                <button type="button" className="shell-button shell-directory-toggle" aria-expanded={expanded}
                  data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === key} title={`${name}（已删除，会话只读）`}
                  onClick={() => toggleGroup(key)}>
                  <span>{name}</span><small className="shell-group-count">{rows.length}</small>
                </button>
              </div>
              {expanded && <div className="shell-directory-rows">{rows.map(row => <div className="shell-deleted-row" key={row.id}>
                {renderSessionRows([row])}
                <button type="button" className="shell-button shell-icon-button" aria-label={`删除会话 ${row.title}`} title="删除会话"
                  disabled={!connection} onClick={() => erasure.ask(row)}><Icon name="close" /></button>
              </div>)}</div>}
            </section>;
          })}
        </section>}
        {connection && (filteredCount > 0 || agedCount > 0) && <div className="shell-filter-note">
          {filteredCount > 0 && <label><input type="checkbox" checked={clientState.showFilteredSessions}
            onChange={event => clientStore.update({ showFilteredSessions: event.target.checked })} />显示已过滤的 {filteredCount} 个会话</label>}
          {agedCount > 0 && <p>{agedCount} 个会话早于 {clientState.sessionRecentDays} 天未列出</p>}
        </div>}
        </div>}
        {hostUpdate}
      </div>
      {connection && archivedCount > 0 && !archiveOpen && <button type="button" className="shell-button shell-archive-toggle"
        onClick={() => setShowArchived(true)}><Icon name="archive" />已归档 {archivedCount}</button>}
      <div className="shell-rail-footer">
        {!phone && <button type="button" className="shell-button shell-icon-button shell-rail-fold" aria-label={foldLabel}
          title={foldLabel} aria-controls="session-navigation" onClick={() => foldRail(!railFolded)}>
          <Icon name={railFolded ? 'railUnfold' : 'railFold'} />{railFolded && updateMark && <HostUpdateDot mark={updateMark} />}</button>}
        <button type="button" className="shell-button shell-icon-button" aria-label="设置" title="设置" onClick={() => openSettings()}><Icon name="settings" /></button>
        {phone ? <PortsButton key={connection?.key ?? 'disconnected'} disabled={!connection} onClick={showPreview}
            onOrigin={setPreviewOrigin} icon={<Icon name="preview" />} />
          : <PortsPopover key={connection?.key ?? 'disconnected'} disabled={!connection} sessionTitle={sessionTitle}
            onOpen={webTabs ? port => void openWebTab(`/preview/${port}/`, true) : undefined} onOrigin={setPreviewOrigin} icon={<Icon name="preview" />} />}
        <button ref={terminalButton} type="button" className="shell-button shell-icon-button shell-terminal-nav" aria-label="终端" title="终端"
          aria-expanded={terminalOpen} aria-controls="workspace-terminal" onClick={toggleTerminal}><Icon name="terminal" /></button>
        <button type="button" className="shell-button shell-icon-button" aria-label="反馈问题" title="反馈问题" disabled={!feedback}
          onClick={() => feedback?.({})}><Icon name="help" /></button>
      </div>
      {openPopup && <RailSessionPopup popup={openPopup} agentGroup={activeAgentGroup}
        startedGroup={activeStartedGroup} startedParent={activeStartedParent} state={state}
        onClear={() => setOpenPopup(undefined)} />}
    </aside>;
}
