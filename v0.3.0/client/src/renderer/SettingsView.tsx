import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClaudeLogin } from './settings/ClaudeLogin.tsx';
import { SettingsFeedbackContext } from './settings/feedback.tsx';
import type { SettingsFeedback } from './settings/feedback.tsx';
import { SettingsGitHub } from './settings/SettingsGitHub.tsx';
import { SettingsModels } from './settings/SettingsModels.tsx';
import { SettingsPolyforge } from './settings/SettingsPolyforge.tsx';
import type { PolyforgeTab } from './settings/SettingsPolyforge.tsx';
import { SettingsShell } from './settings/SettingsShell.tsx';
import { SettingsTiers } from './settings/SettingsTiers.tsx';
import { SettingsWorkstations } from './settings/SettingsWorkstations.tsx';
import type { SettingsPreferences, SettingsSessionFilter, SettingsViewProps } from './settings/types.ts';
import { hideRules, maxRecentDays, recentDays } from './session-filter.ts';
import { InlineField, InlineSelect, InlineStatus, InlineSwitch, useInstant } from './settings/inline.tsx';
import { Button, choices, Empty, Icon, PageHead, SectionHead, useSettingsAction } from './settings/ui.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { SettingsOnboarding } from './settings/SettingsOnboarding.tsx';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';

const categories = [
  ['account', '账户', 'key'], ['general', '常规', 'settings'], ['models', 'Harness', 'terminal'],
  ['tiers', '能力档', 'flow'], ['polyforge', 'Polyforge', 'grid'],
] as const;
const generalSections = [
  ['appearance', '外观', 'moon'], ['preferences', '使用偏好', 'settings'], ['shell', 'Shell', 'terminal'],
  ['workstation', '主机', 'computer'], ['github', 'GitHub', 'link'], ['onboarding', '入门与演示', 'spark'],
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
    initialPage === 'cells' || initialPage === 'projects' || initialPage === 'workflow' || initialPage === 'workspaces' ? 'polyforge' : 'general');
  const [general, setGeneral] = useState<GeneralSection>(initialPage === 'workstation' ? 'workstation' : 'appearance');
  const [polyTab, setPolyTab] = useState<PolyforgeTab>(initialPage === 'projects' || initialPage === 'workflow' || initialPage === 'workspaces' ? initialPage : 'cells');
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const [message, setMessage] = useState('');
  const feedback = useMemo<SettingsFeedback>(() => ({ notify: setMessage }), []);
  // 主机 and GitHub act on the shown host only (each host signs in to GitHub on its own).
  const stationScope = page === 'general' && (general === 'workstation' || general === 'github');
  const clientScope = page === 'account' || (page === 'general' && !stationScope);
  const workstationName = workstation ? (workstation.local && workstation.name !== '本机' ? `本机 · ${workstation.name}` : workstation.name) : '未连接';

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
    const target = scroll.current?.querySelector('section:not([hidden]) > .pf-settings-page-head h2');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [page, polyTab]);

  function navigate(next: Category) {
    if (next === page) return;
    navigated.current = true;
    setPage(next);
  }

  function close() {
    onClose();
  }

  return <dialog className="pf-settings" data-view={page} data-theme={shownTheme}
    ref={dialog} aria-labelledby={titleId} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here; Escape in an edit dialog closes only that dialog.
    onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); close(); }}>
    <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={close} />
    </header>
    <div className="pf-settings-layout">
      <nav className="pf-settings-categories" aria-label="设置分类">
        {categories.map(([id, label, glyph]) => <button key={id} type="button" aria-current={page === id ? 'page' : undefined}
          onClick={() => navigate(id)}><Icon name={glyph} />{label}</button>)}
      </nav>
      <div className="pf-settings-content" ref={scroll}>
        <p className="pf-settings-scope"><Icon name={clientScope ? 'settings' : 'computer'} />
          {clientScope ? '所有主机' : `主机 / ${workstationName}`}</p>
        {props.issues?.station && <p className="pf-settings-error pf-settings-station-issue" role="note">{props.issues.station}</p>}
        {(props.settingsLoading || props.settingsError) && !clientScope && page !== 'polyforge' && <div className="pf-settings-read-state">
          {props.settingsLoading && <p className="pf-settings-muted" role="status">正在读取主机设置…</p>}
          {props.settingsError && <p className="pf-settings-error" role="alert">{props.settingsError}</p>}
          {props.settingsError && props.onRefreshSettings && <Button onClick={() => void props.onRefreshSettings?.()}>重试</Button>}
        </div>}
        <SettingsFeedbackContext value={feedback}>
        <section className="pf-settings-harness-page" aria-label="Harness 设置" hidden={page !== 'models'} key={`${workstation?.id ?? ''}-${Boolean(props.claudeLoginEnabled || props.claudeLoginTransport)}`}>
          <SettingsModels props={props} active={page === 'models'} claudePanel={onAuthenticated => <ClaudeLogin active={page === 'models'}
            enabled={Boolean(props.claudeLoginEnabled || props.claudeLoginTransport)} transport={props.claudeLoginTransport}
            onAuthenticated={onAuthenticated} />} />
        </section>
        {page === 'account' && <section aria-label="账户设置">
          <PageHead title="账户" />
          {props.account ? <section className="pf-settings-info-block"><h3>{props.account.name}</h3><p>{props.account.description}</p></section> :
            <Empty>账户暂未接入，Claude Code 登录见「Harness」</Empty>}
        </section>}
        {page === 'general' && <section aria-label="常规设置">
          <PageHead title="常规" description={stationScope ? '仅作用于当前主机。' : '作用于所有主机。'} />
          <div className="pf-settings-split pf-settings-general">
            <nav aria-label="常规分类">
              {generalSections.map(([id, label, glyph]) => <button key={id} type="button" className="pf-settings-list-row"
                aria-pressed={general === id} onClick={() => setGeneral(id)}><Icon name={glyph} />{label}</button>)}
            </nav>
            <div className="pf-settings-detail" aria-label="常规设置详情">
              <General props={props} section={general} />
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
  </dialog>;
}

const px = (values: readonly string[]) => values.map(value => ({ value, label: `${value} px` }));

const daysProblem = (value: string) =>
  /^\d+$/.test(value) && recentDays(Number(value)) !== undefined ? undefined : `请填写 0–${maxRecentDays} 的整数天数。`;

/** The sidebar's session filter, each value saved in place (see ../session-filter.ts). */
function SessionFilterRows({ filter, onChange }: { filter: SettingsSessionFilter; onChange?: (patch: Partial<SettingsSessionFilter>) => void }) {
  return <>
    <InlineField label="隐藏规则" multiline mono value={filter.hideRules.join('\n')} placeholder="例如 Execute the pinned skill entry"
      description="每行一个关键词（Shift+Enter 换行），名称或首条消息含该词的会话不在侧栏列出（不分大小写）。"
      onSave={onChange && (value => onChange({ hideRules: hideRules(value.split('\n')) }))} />
    <InlineSwitch label="显示已过滤的会话" description="仍列出被隐藏规则命中的会话。" checked={filter.showFiltered}
      onChange={onChange && (showFiltered => onChange({ showFiltered }))} />
    <InlineField label="只显示最近 N 天" description={`按最近活动时间，0–${maxRecentDays}，0 为不限；打开中的会话始终列出。`}
      value={String(filter.recentDays)} inputMode="numeric" validate={daysProblem}
      onSave={onChange && (value => onChange({ recentDays: Number(value) }))} />
  </>;
}
const widths = choices([['narrow', '窄'], ['moderate', '适度'], ['tiled', '平铺']]);
const shortcuts = choices([['enter', 'Enter'], ['modifier', 'Ctrl / ⌘ + Enter']]);
const themeChoices = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] as const;
type ThemeChoice = NonNullable<SettingsPreferences['theme']>;

/** 主题 as swatches, applied on change; a refusal goes back to the saved theme and says why. */
function ThemeOptions({ value, onChange }: { value?: ThemeChoice; onChange?: (theme: ThemeChoice) => void | Promise<void> }) {
  const theme = useInstant(value, onChange && ((next?: ThemeChoice) => onChange(next ?? 'system')));
  return <fieldset className="pf-settings-theme-options" disabled={!theme.enabled}>
    <legend>主题<InlineStatus phase={theme.phase} /></legend>
    {themeChoices.map(([choice, label]) => <label key={choice}>
      <input className="pf-settings-sr" type="radio" name="pf-settings-theme" checked={theme.value === choice}
        onChange={() => theme.change(choice)} />
      <span className="pf-settings-theme-swatch" data-swatch={choice} aria-hidden="true"><span><i /><i /><i /></span></span>
      <span>{label}</span>
    </label>)}
    {theme.error && <p className="pf-settings-error pf-inline-error" role="alert">{theme.error}</p>}
  </fieldset>;
}

function General({ props, section }: { props: SettingsViewProps; section: GeneralSection }) {
  const { preferences: prefs, onChangePreferences, onOpenOnboarding } = props;
  const action = useSettingsAction();
  // Each control applies on change and shows its own refusal.
  const save = onChangePreferences && ((patch: Partial<SettingsPreferences>) => onChangePreferences(patch));
  const display = section === 'appearance' || section === 'preferences';
  return <>
    {section === 'appearance' && <>
      <ThemeOptions value={prefs?.theme} onChange={save && (theme => save({ theme }))} />
      <section className="pf-settings-group">
        <SectionHead title="字体与排版" />
        <InlineSelect label="对话字号" value={prefs?.chatFontSize} options={px(['14', '16', '18', '20'])}
          onChange={save && prefs?.chatFontSize !== undefined ? value => save({ chatFontSize: value as SettingsPreferences['chatFontSize'] }) : undefined} />
        <InlineSelect label="会话宽度" value={prefs?.chatContentWidth} options={widths}
          onChange={save && prefs?.chatContentWidth !== undefined ? value => save({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }) : undefined} />
      </section>
    </>}
    {section === 'preferences' && <>
      <SectionHead title="对话" />
      <InlineSelect label="发送快捷键" value={prefs?.chatSendKey} options={shortcuts}
        onChange={save && prefs?.chatSendKey !== undefined ? value => save({ chatSendKey: value as SettingsPreferences['chatSendKey'] }) : undefined} />
      <InlineSelect label="窗格最小宽度" description="桌面分屏放不下时可左右滚动。" value={prefs?.paneMinWidth} options={px(['280', '320', '380', '440', '640'])}
        onChange={save && prefs?.paneMinWidth !== undefined ? value => save({ paneMinWidth: value as SettingsPreferences['paneMinWidth'] }) : undefined} />
      <section className="pf-settings-group"><SectionHead title="侧栏" />
        <InlineSwitch label="紧凑列表" description="缩小行高，一屏显示更多。" checked={prefs?.compact ?? false}
          onChange={save && prefs?.compact !== undefined ? compact => save({ compact }) : undefined} />
        {props.sessionFilter && <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />}
      </section>
      <section className="pf-settings-group"><SectionHead title="通知" />
        {/* Browsers offer system notifications only in a secure context: not over plain HTTP elsewhere than loopback. */}
        <InlineSwitch label="接收权限与工单问题提醒" description={window.isSecureContext ? undefined : 'HTTP 主机不支持系统通知。'}
          checked={window.isSecureContext && (prefs?.notifications ?? false)} onChange={save && window.isSecureContext &&
            prefs?.notifications !== undefined ? notifications => save({ notifications }) : undefined} />
      </section>
    </>}
    {section === 'shell' && <SettingsShell props={props} />}
    {section === 'workstation' && <SettingsWorkstations props={props} />}
    {section === 'github' && <SettingsGitHub enabled={Boolean(props.workstation?.connected)} />}
    {section === 'onboarding' && <>
      <SectionHead title="入门与演示" />
      <div className="pf-settings-row"><span>首次使用<small>从连接主机到打开第一个会话。</small></span>
        <Button icon={<Icon name="arrow" />} disabled={!onOpenOnboarding || action.pending}
          onClick={() => onOpenOnboarding && void action.run(() => onOpenOnboarding())}>打开引导</Button>
      </div>
      {!onOpenOnboarding && <Empty>入门引导暂未接入</Empty>}
    </>}
    {display && !onChangePreferences && <Empty>偏好暂未接入{prefs ? '，当前值只读' : ''}</Empty>}
    {section === 'preferences' && onChangePreferences && prefs?.chatSendKey === undefined && prefs?.paneMinWidth === undefined &&
      prefs?.compact === undefined && prefs?.notifications === undefined && <Empty>使用偏好暂未接入</Empty>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
  </>;
}
