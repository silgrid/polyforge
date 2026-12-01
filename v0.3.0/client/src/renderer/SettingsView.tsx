import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { harnessLabel } from '../shared/contract.ts';
import { ClaudeLogin } from './settings/ClaudeLogin.tsx';
import { SettingsFeedbackContext } from './settings/feedback.tsx';
import type { SettingsFeedback } from './settings/feedback.tsx';
import { harnesses, installationState, SettingsModels } from './settings/SettingsModels.tsx';
import { SettingsPolyforge } from './settings/SettingsPolyforge.tsx';
import type { PolyforgeTab } from './settings/SettingsPolyforge.tsx';
import { SettingsTiers } from './settings/SettingsTiers.tsx';
import { SettingsWorkstationAdd } from './settings/SettingsWorkstationAdd.tsx';
import type { SettingsPreferences, SettingsSessionFilter, SettingsViewProps } from './settings/types.ts';
import { hideRules, maxRecentDays, recentDays } from './session-filter.ts';
import { Button, choices, Empty, Icon, PageHead, Row, SectionHead, Select, Switch, useSettingsAction } from './settings/ui.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import { installationLabels } from './useHarnessSetup.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { SettingsVersionPopover } from './settings/SettingsVersionPopover.tsx';
export { SettingsOnboarding } from './settings/SettingsOnboarding.tsx';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';

const categories = [
  ['account', '账户', 'key'], ['general', '常规', 'settings'], ['models', 'Harness', 'terminal'],
  ['tiers', '能力档', 'flow'], ['polyforge', 'Polyforge', 'grid'],
] as const;
const generalSections = [
  ['appearance', '外观', 'moon'], ['preferences', '使用偏好', 'settings'],
  ['workstation', '当前工作站', 'computer'], ['onboarding', '入门与演示', 'spark'],
] as const;

type Category = typeof categories[number][0];
type GeneralSection = typeof generalSections[number][0];

/** Keep this component mounted; set open to false in onClose. See SettingsViewProps for data ownership. */
export function SettingsView(props: SettingsViewProps) {
  return props.open ? <SettingsDialog key={props.initialPage} props={props} /> : null;
}

function SettingsDialog({ props }: { props: SettingsViewProps }) {
  const { initialPage = 'general', onClose, workstation } = props;
  // The page's own root carries the theme in App; a fixture without App gets it from here.
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const [page, setPage] = useState<Category>(initialPage === 'models' ? 'models' :
    initialPage === 'cells' || initialPage === 'workflow' || initialPage === 'workspaces' ? 'polyforge' : 'general');
  const [general, setGeneral] = useState<GeneralSection>(initialPage === 'workstation' ? 'workstation' : 'appearance');
  const [polyTab, setPolyTab] = useState<PolyforgeTab>(initialPage === 'workflow' || initialPage === 'workspaces' ? initialPage : 'cells');
  const [addingWorkstation, setAddingWorkstation] = useState(initialPage === 'workstation-add');
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const [message, setMessage] = useState('');
  const feedback = useMemo<SettingsFeedback>(() => ({ notify: setMessage }), []);
  const stationScope = page === 'general' && general === 'workstation';
  const clientScope = page === 'account' || (page === 'general' && !stationScope);
  const workstationName = workstation ? (workstation.local && workstation.name !== '本机' ? `本机 · ${workstation.name}` : workstation.name) : '未连接工作站';

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('[data-settings-focus]')?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    if (!navigated.current) return;
    scroll.current?.scrollTo(0, 0);
    const target = addingWorkstation ? dialog.current?.querySelector('[data-settings-focus]') :
      scroll.current?.querySelector('section:not([hidden]) > .pf-settings-page-head h2');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [page, polyTab, addingWorkstation]);

  function navigate(next: Category) {
    if (next === page) return;
    navigated.current = true;
    setPage(next);
  }

  function close() {
    if (addingWorkstation && initialPage !== 'workstation-add') setAddingWorkstation(false);
    else onClose();
  }

  return <dialog className="pf-settings" data-view={addingWorkstation ? 'workstation-add' : page} data-theme={shownTheme}
    ref={dialog} aria-labelledby={titleId} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here; Escape in an edit dialog closes only that dialog.
    onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); close(); }}>
    <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus>{!addingWorkstation && <Icon name="settings" />}{addingWorkstation ? '添加远程工作站' : 'Client App 设置'}</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={close} />
    </header>
    {addingWorkstation ? <SettingsWorkstationAdd props={props} onBack={close} /> : <>
      <div className="pf-settings-layout">
        <nav className="pf-settings-categories" aria-label="设置分类">
          {categories.map(([id, label, glyph]) => <button key={id} type="button" aria-current={page === id ? 'page' : undefined}
            onClick={() => navigate(id)}><Icon name={glyph} />{label}</button>)}
        </nav>
        <div className="pf-settings-content" ref={scroll}>
          <p className="pf-settings-scope"><Icon name={clientScope ? 'settings' : 'computer'} />
            {clientScope ? 'Client App' : `${stationScope ? '当前工作站' : 'Workspace'} / ${workstationName}`}</p>
          {props.issues?.station && <p className="pf-settings-error pf-settings-station-issue" role="note">{props.issues.station}</p>}
          {(props.settingsLoading || props.settingsError) && !clientScope && page !== 'polyforge' && <div className="pf-settings-read-state">
            {props.settingsLoading && <p className="pf-settings-muted" role="status">正在读取工作站设置…</p>}
            {props.settingsError && <p className="pf-settings-error" role="alert">{props.settingsError}</p>}
            {props.settingsError && props.onRefreshSettings && <Button onClick={() => void props.onRefreshSettings?.()}>重试</Button>}
          </div>}
          <SettingsFeedbackContext value={feedback}>
          <section className="pf-settings-harness-page" aria-label="Harness 设置" hidden={page !== 'models'} key={`${workstation?.id ?? ''}-${Boolean(props.claudeLoginEnabled || props.claudeLoginTransport)}`}>
            <SettingsModels props={props} claudePanel={onAuthenticated => <ClaudeLogin active={page === 'models'}
              enabled={Boolean(props.claudeLoginEnabled || props.claudeLoginTransport)} transport={props.claudeLoginTransport}
              onAuthenticated={onAuthenticated} />} />
          </section>
          {page === 'account' && <section aria-label="账户设置">
            <PageHead title="账户" />
            {props.account ? <section className="pf-settings-info-block"><h3>{props.account.name}</h3><p>{props.account.description}</p></section> :
              <Empty>Client App 账户尚未接入。Claude Code 登录位于「Harness」。</Empty>}
          </section>}
          {page === 'general' && <section aria-label="常规设置">
            <PageHead title="常规" description={stationScope ? '此处的配置仅用于当前工作站。' : '这些偏好随客户端应用到所有工作站。'} />
            <div className="pf-settings-split pf-settings-general">
              <nav aria-label="常规分类">
                {generalSections.map(([id, label, glyph]) => <button key={id} type="button" className="pf-settings-list-row"
                  aria-pressed={general === id} onClick={() => setGeneral(id)}><Icon name={glyph} />{label}</button>)}
              </nav>
              <div className="pf-settings-detail" aria-label="常规设置详情">
                <General props={props} section={general} onAddWorkstation={() => { navigated.current = true; setAddingWorkstation(true); }} />
              </div>
            </div>
          </section>}
          {page === 'tiers' && <section aria-label="能力档设置" key={`tiers-${workstation?.id}`}><SettingsTiers props={props} /></section>}
          {page === 'polyforge' && <section aria-label="Polyforge 设置" key={`polyforge-${workstation?.id}`}>
            <SettingsPolyforge props={props} tab={polyTab} selectTab={tab => { navigated.current = true; setPolyTab(tab); }}
              focusWorkspace={initialPage === 'workspaces' ? props.focusWorkspace : undefined} />
          </section>}
          </SettingsFeedbackContext>
        </div>
      </div>
      <footer className="pf-settings-footer">
        <div className="pf-settings-footer-notes">
          <p className="pf-settings-feedback" role="status">{message}</p>
        </div>
        <Button kind="primary" onClick={close}>完成</Button>
      </footer>
    </>}
  </dialog>;
}

/** Each Harness's install state on the current workstation, as the Harness page reads it. */
function WorkstationHarnesses({ setup }: { setup: SettingsViewProps['harnessSetup'] }) {
  return <section className="pf-settings-group" aria-label="Harness">
    <SectionHead title="Harness" />
    <dl className="pf-settings-info">{harnesses.map(harness => {
      const { state, version } = installationState(setup, harness);
      const tone = state === 'ready' ? 'green' : state === 'failed' ? 'red' : state === 'missing' ? 'amber' : undefined;
      return <Fragment key={harness}>
        <dt>{harnessLabel(harness)}</dt>
        <dd><span className="pf-settings-badge" data-tone={tone}>{state ? installationLabels[state] : setup?.loading ? '正在检查…' : '未知'}
          {state === 'ready' && version ? ` · ${version}` : ''}</span></dd>
      </Fragment>;
    })}</dl>
    {setup?.readError && <p className="pf-settings-error" role="alert">无法检查 Harness 安装状态。{setup.readError}</p>}
  </section>;
}

const px = (values: readonly string[]) => values.map(value => ({ value, label: `${value} px` }));

/** The sidebar's session filter; edits apply at once (see ../session-filter.ts). */
function SessionFilterRows({ filter, onChange }: { filter: SettingsSessionFilter; onChange?: (patch: Partial<SettingsSessionFilter>) => void }) {
  // The text keeps blank lines while typing; the saved rules drop them.
  const [rules, setRules] = useState(() => filter.hideRules.join('\n'));
  const [days, setDays] = useState(String(filter.recentDays));
  const daysValue = /^\d+$/.test(days.trim()) ? Number(days.trim()) : NaN;
  const daysValid = Number.isSafeInteger(daysValue) && daysValue >= 0 && daysValue <= maxRecentDays;
  return <>
    <label className="pf-settings-row pf-settings-filter-rules">
      <span>隐藏规则<small>每行一个关键词，会话名称或首条消息包含它（不区分大小写）就不在侧栏列出。</small></span>
      <textarea rows={4} value={rules} spellCheck={false} disabled={!onChange} placeholder="例如 Execute the pinned skill entry"
        onChange={event => { setRules(event.target.value); onChange?.({ hideRules: hideRules(event.target.value.split('\n')) }); }} />
    </label>
    <Row label="显示已过滤的会话" description="仍列出被隐藏规则命中的会话。"><Switch checked={filter.showFiltered}
      onChange={onChange && (showFiltered => onChange({ showFiltered }))} /></Row>
    <Row label="只显示最近 N 天" description={`按会话最近活动时间，0 表示全部，范围 0–${maxRecentDays}。正在使用的会话始终列出。`}>
      <input className="pf-settings-days" type="number" min={0} max={maxRecentDays} step={1} value={days} disabled={!onChange}
        aria-invalid={!daysValid || undefined} onChange={event => {
          setDays(event.target.value);
          const value = recentDays(Number(event.target.value.trim() || NaN));
          if (value !== undefined && /^\d+$/.test(event.target.value.trim())) onChange?.({ recentDays: value });
        }} onBlur={() => setDays(String(filter.recentDays))} />
    </Row>
    {!daysValid && <p className="pf-settings-error" role="alert">请填写 0–{maxRecentDays} 的整数天数。</p>}
  </>;
}
const widths = choices([['narrow', '窄'], ['moderate', '适度'], ['tiled', '平铺']]);
const shortcuts = choices([['enter', 'Enter'], ['modifier', 'Ctrl / ⌘ + Enter']]);
const themeChoices = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] as const;

function General({ props, section, onAddWorkstation }: { props: SettingsViewProps; section: GeneralSection; onAddWorkstation: () => void }) {
  const { preferences: prefs, onChangePreferences, onOpenOnboarding, workstation } = props;
  const action = useSettingsAction();
  // Controls stay enabled while a change saves, so a switch keeps keyboard focus; run drops a second change meanwhile.
  const change = onChangePreferences && ((patch: Partial<SettingsPreferences>) => void action.run(() => onChangePreferences(patch)));
  const display = section === 'appearance' || section === 'preferences';
  return <>
    {section === 'appearance' && <>
      <fieldset className="pf-settings-theme-options" disabled={!change}>
        <legend>主题</legend>
        {themeChoices.map(([theme, label]) => <label key={theme}>
          <input className="pf-settings-sr" type="radio" name="pf-settings-theme" checked={prefs?.theme === theme}
            onChange={() => change?.({ theme })} />
          <span className="pf-settings-theme-swatch" data-swatch={theme} aria-hidden="true"><span><i /><i /><i /></span></span>
          <span>{label}</span>
        </label>)}
      </fieldset>
      <section className="pf-settings-group">
        <SectionHead title="字体与排版" />
        <Row label="对话字号"><Select value={prefs?.chatFontSize} options={px(['14', '16', '18', '20'])}
          onChange={change && prefs?.chatFontSize !== undefined ? value => change({ chatFontSize: value as SettingsPreferences['chatFontSize'] }) : undefined} /></Row>
        <Row label="会话宽度"><Select value={prefs?.chatContentWidth} options={widths}
          onChange={change && prefs?.chatContentWidth !== undefined ? value => change({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }) : undefined} /></Row>
      </section>
    </>}
    {section === 'preferences' && <>
      <SectionHead title="对话" />
      <Row label="发送快捷键"><Select value={prefs?.chatSendKey} options={shortcuts}
        onChange={change && prefs?.chatSendKey !== undefined ? value => change({ chatSendKey: value as SettingsPreferences['chatSendKey'] }) : undefined} /></Row>
      <Row label="窗格最小宽度" description="桌面分屏放不下时可左右滚动。"><Select value={prefs?.paneMinWidth} options={px(['280', '320', '380', '440', '640'])}
        onChange={change && prefs?.paneMinWidth !== undefined ? value => change({ paneMinWidth: value as SettingsPreferences['paneMinWidth'] }) : undefined} /></Row>
      <section className="pf-settings-group"><SectionHead title="侧栏" />
        <Row label="紧凑列表" description="缩减列表行高，在同一屏显示更多内容。"><Switch checked={prefs?.compact ?? false}
          onChange={change && prefs?.compact !== undefined ? compact => change({ compact }) : undefined} /></Row>
        {props.sessionFilter && <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />}
      </section>
      <section className="pf-settings-group"><SectionHead title="通知" />
        <Row label="接收权限与工单问题提醒"><Switch checked={prefs?.notifications ?? false}
          onChange={change && prefs?.notifications !== undefined ? notifications => change({ notifications }) : undefined} /></Row>
      </section>
    </>}
    {section === 'workstation' && <>
      <PageHead title={workstation?.name ?? '当前工作站'} actions={<>
        {workstation?.connected && props.onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={action.pending} onClick={() => void action.run(() => props.onRefreshSettings?.())}>刷新配置</Button>}
        {workstation?.connected && props.onDisconnectWorkstation && <Button disabled={action.pending} onClick={() => void action.run(() => props.onDisconnectWorkstation?.())}>断开连接</Button>}
        <Button icon={<Icon name="plus" />} onClick={onAddWorkstation}>{props.allowWorkstationAddressChange === false ? '连接工作站' : '添加远程工作站'}</Button>
      </>} />
      <section className="pf-settings-group" aria-label="连接与运行环境">
        <SectionHead title="连接与运行环境" />
        {workstation ? <dl className="pf-settings-info">
          <dt>工作站地址</dt><dd><code>{workstation.address}</code></dd>
          <dt>连接状态</dt><dd>{workstation.connected ? '已连接' : '未连接'}</dd>
          <dt>工作站版本</dt><dd><code>{props.bundleVersion ?? '未知'}</code></dd>
        </dl> : <Empty>当前未连接工作站。</Empty>}
      </section>
      {workstation && <WorkstationHarnesses setup={props.harnessSetup} />}
    </>}
    {section === 'onboarding' && <>
      <SectionHead title="入门与演示" />
      <div className="pf-settings-row"><span>首次使用<small>从连接工作站到打开第一个会话。</small></span>
        <Button icon={<Icon name="arrow" />} disabled={!onOpenOnboarding || action.pending}
          onClick={() => onOpenOnboarding && void action.run(() => onOpenOnboarding())}>打开引导</Button>
      </div>
      {!onOpenOnboarding && <Empty>入门引导尚未接入。</Empty>}
    </>}
    {display && !onChangePreferences && <Empty>客户端偏好尚未接入{prefs ? '，当前值仅供查看' : ''}。</Empty>}
    {section === 'preferences' && onChangePreferences && prefs?.chatSendKey === undefined && prefs?.paneMinWidth === undefined &&
      prefs?.compact === undefined && prefs?.notifications === undefined && <Empty>使用偏好尚未接入。</Empty>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
  </>;
}
