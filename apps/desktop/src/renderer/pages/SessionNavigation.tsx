import { Fragment, useContext, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { useRefreshAsk } from '../refresh-ask.tsx';
import { SettingsVersionPopover } from '../settings/SettingsVersionPopover.tsx';
import { PortsButton, PortsPopover } from '@polyforge/ui/files/shell';
import { RailMenu } from '@polyforge/ui/kit/components';
import { agentsKey, agentsLabel, deletedKey, directoryKey, directoryLabel, groupKey, isPinned, workspaceKey } from '@polyforge/ui/session/model';
import { SessionRow, startedSummary, startedWith } from '@polyforge/ui/session/pane';
import { NewSession } from '../NewSession.tsx';
import { RailFlyout } from '../RailFlyout.tsx';
import { BackIcon } from '@polyforge/ui/kit/components';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import brandMark from '../pwa/favicon.svg';
import { HostUpdateDot } from '../NativeHostUpdateCard.tsx';
import { Icon } from './ShellIcon.tsx';
import { type useDesktop, workspaceTags } from '../useDesktop.tsx';

export function SessionNavigation({ state, hostUpdate, updateMark }: { state: ReturnType<typeof useDesktop>; hostUpdate?: ReactNode; updateMark?: string }) {
  const { restoring, layout, filter, setFilter, erasure, setShowArchived, phone, clientState, clientStore,
    generalExpanded, setGeneralExpanded, workspacesExpanded, setWorkspacesExpanded, showFilter, setShowFilter, listError,
    mobileNav, filterInput, connection, loadWorkspaces, onConversationPage, memoryOpen, workItemsOpen,
    workflowsOpen, agentsOpen, aihubOpen, railFolded, foldRail, railTitle, workspaceState, workspaceIndex, removedWorkspaceTitle, root,
    session, sessionPlace, filteredCount, agedCount, term, activity,
    archivedGroups, archivedCount, archiveOpen, directoryRows, deletedRows, generalRows, agentRows, workspaceGroups, openGroup, started,
    generalOpen, workspacesOpen, polyforgeOpen, deletedOpen, shownCount, workstationSettings, debugVersions, sessionTitle,
    canCreate, openWorkspaceAdd, configureWorkspace, openSettings, showMemory, showWorkItems, showWorkflows,
    showAgents, showDashboard, showPreview, setPreviewOrigin, webTabs, openWebTab, toggleGroup, openSession, renameSession,
    askArchive, archiveSession, publishSession, pinSession, reload, pulledRefresh, listPull, placeLabel } = state;
  const feedback = useContext(FeedbackContext);
  const { askRefresh, refreshDialog } = useRefreshAsk();
  const foldLabel = railFolded ? `展开侧栏${updateMark ? `，${updateMark}` : ''}` : '收起侧栏';
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  function renderSessionRows(rows: Session[], readOnly = false, under = false): ReactNode {
    return rows.map((row, at) => <Fragment key={row.id}>
      {at > 0 && isPinned(rows[at - 1]) && !isPinned(row) && <hr className="shell-pins-line" />}
      <SessionRow row={row} place={under ? startedWith(row) : row.agent && placeLabel(row)} icon={Icon} current={onConversationPage && row.id === session?.id} activity={activity(row.id)}
        onOpen={() => openSession(row)} actions={readOnly ? { kind: 'none' } : row.archived
          ? { kind: 'archived', onRestore: () => void archiveSession(row, false) }
          : { kind: 'listed', onRename: name => renameSession(row, name), onReload: () => reload(row), onArchive: () => askArchive(row),
            onPublish: shared => void publishSession(row, shared), onPin: pinned => void pinSession(row, pinned),
            onDelete: () => erasure.ask(row) }} />
      {!term && started.has(row.id) && renderStarted(row.id, started.get(row.id)!)}
    </Fragment>);
  }

  function renderStarted(id: string, rows: Session[]) {
    const open = unfolded.has(id) || (onConversationPage && rows.some(row => row.id === session?.id));
    return <div className="shell-started">
      <button type="button" className="shell-button shell-started-toggle" aria-expanded={open}
        onClick={() => setUnfolded(current => new Set(open ? [...current].filter(item => item !== id) : [...current, id]))}>
        <Icon name={open ? 'chevron' : 'arrow'} />{startedSummary(rows, activity)}</button>
      {open && <div className="shell-directory-rows">{renderSessionRows(rows, false, true)}</div>}
    </div>;
  }

  const pageLinks = <>
    <button className="shell-button" aria-label="工单入口" aria-current={workItemsOpen ? 'page' : undefined}
      onClick={showWorkItems}><Icon name="jobs" /><span className="shell-rail-label">工单</span></button>
    <button className="shell-button shell-memory-nav" aria-current={memoryOpen ? 'page' : undefined}
      onClick={showMemory}><Icon name="folder" /><span className="shell-rail-label">记忆</span></button>
    <button className="shell-button shell-workflows-nav" aria-current={workflowsOpen ? 'page' : undefined}
      onClick={showWorkflows}><Icon name="flow" /><span className="shell-rail-label">工作流</span></button>
    <button className="shell-button shell-agents-nav" aria-current={agentsOpen ? 'page' : undefined}
      onClick={showAgents}><Icon name="agent" /><span className="shell-rail-label">{agentsLabel}</span></button>
    <button className="shell-button shell-aihub-nav" aria-current={aihubOpen ? 'page' : undefined}
      onClick={showDashboard}><Icon name="grid" /><span className="shell-rail-label">AIHub</span></button>
  </>;
  const workspaceTools = <>
    <button className="shell-button shell-icon-button shell-filter-toggle" aria-label="筛选会话" aria-expanded={showFilter} disabled={!connection}
      onClick={() => { if (showFilter) setFilter(''); setShowFilter(!showFilter); }}><Icon name="search" /></button>
    <button className="shell-button shell-icon-button" aria-label="添加工作空间" title="添加工作空间" disabled={!connection}
      onClick={() => openWorkspaceAdd()}><Icon name="plus" /></button>
  </>;
  const filterField = <label className="shell-filter"><Icon name="search" /><input ref={filterInput} aria-label="筛选会话" placeholder="筛选会话"
    value={filter} onChange={event => setFilter(event.target.value)} disabled={!connection} /></label>;
  const agentsExpanded = Boolean(term) || openGroup === agentsKey;
  const workspaceGroupsView = (close?: () => void) => <section className="shell-workspace-groups" aria-label="工作空间">
    {connection && (!term || agentRows.length > 0) && <section className="shell-directory shell-workspace">
      <div className="shell-directory-head">
        <button type="button" className="shell-button shell-directory-toggle" aria-expanded={agentsExpanded}
          data-current={onConversationPage && sessionPlace && groupKey(sessionPlace) === agentsKey} onClick={() => toggleGroup(agentsKey)}>
          <Icon name="folder" /><span className="shell-workspace-label"><span className="shell-workspace-name">{agentsLabel}</span>
            <small className="shell-workspace-tags">智能体的会话都在这里</small></span>
          <small className="shell-group-count">{agentRows.length}</small>
        </button>
      </div>
      {agentsExpanded && <div className="shell-directory-rows">{agentRows.length ? renderSessionRows(agentRows)
        : <p className="shell-list-note shell-group-empty">还没有智能体的会话。点工作空间的加号就能开一个。</p>}</div>}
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
          <NewSession state={state} pane={layout.selected} cwd={path} onChosen={close}>{start => <button className="shell-button shell-icon-button"
            aria-label={`在 ${name} 新建会话`} aria-haspopup="menu" disabled={!canCreate} onClick={start}><Icon name="plus" /></button>}</NewSession>
        </div>
        {expanded && <div className="shell-directory-rows">{rows.length ? renderSessionRows(rows)
          : <p className="shell-list-note shell-group-empty">暂无会话</p>}</div>}
  </section>;
    })}
    {connection && !term && !workspaceGroups.length && workspaceIndex &&
      <p className="shell-list-note shell-group-empty">暂无工作空间</p>}
  </section>;
  const generalNew = (close?: () => void) => <NewSession state={state} pane={layout.selected} cwd={root} onChosen={close}>{start => <button className="shell-button shell-icon-button"
    aria-label="新建对话" title="在主机根目录中创建会话" aria-haspopup="menu" disabled={!canCreate} onClick={start}><Icon name="plus" /></button>}</NewSession>;
  const generalRowsView = <div className="shell-directory-rows shell-general-rows">{renderSessionRows(generalRows)}
    {connection && !term && !generalRows.length && <p className="shell-list-note shell-group-empty">暂无对话</p>}</div>;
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
        <RailFlyout label="polyforge" icon={<Icon name="grid" />}>{close => <>
          <div className="shell-flyout-head"><span>polyforge</span></div>
          <div className="shell-rail-links" onClick={close}>{pageLinks}</div></>}</RailFlyout>
        <RailFlyout label="工作空间" icon={<Icon name="workspace" />}>{close => <>
          <div className="shell-flyout-head"><span>工作空间</span>{workspaceTools}</div>
          {showFilter && filterField}
          <div className="shell-flyout-list">{workspaceGroupsView(close)}</div></>}</RailFlyout>
        <RailFlyout label="对话" icon={<Icon name="session" />}>{close => <>
          <div className="shell-flyout-head"><span>对话</span>{generalNew(close)}</div>
          <div className="shell-flyout-list">{generalRowsView}</div></>}</RailFlyout>
      </div>}
      <section className="shell-fold-section shell-polyforge-card" aria-label="polyforge">
        {!phone && <div className="shell-projects-heading">
          <button type="button" className="shell-button shell-section-toggle" aria-expanded={polyforgeOpen}
            onClick={() => clientStore.update({ polyforgeFolded: polyforgeOpen })}><Icon name={polyforgeOpen ? 'chevron' : 'arrow'} /><span>polyforge</span></button>
        </div>}
        {(phone || polyforgeOpen) && <div className="shell-rail-links">{pageLinks}</div>}
      </section>
      <div className="shell-projects-heading">
        <button type="button" className="shell-button shell-section-toggle" aria-expanded={workspacesOpen}
          onClick={() => setWorkspacesExpanded(!workspacesExpanded)}><Icon name={workspacesOpen ? 'chevron' : 'arrow'} /><span>工作空间</span></button>
        {workspaceTools}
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
          {generalOpen && generalRowsView}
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
                {renderSessionRows([row], true)}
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
        <button type="button" className="shell-button shell-icon-button" aria-label="反馈问题" title="反馈问题" disabled={!feedback}
          onClick={() => feedback?.({})}><Icon name="help" /></button>
      </div>
    </aside>;
}
