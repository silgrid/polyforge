import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClaudeLogin } from './settings/ClaudeLogin.tsx';
import { SettingsFeedbackContext } from './settings/feedback.tsx';
import type { SettingsFeedback } from './settings/feedback.tsx';
import { SettingsEnvironment } from './settings/SettingsEnvironment.tsx';
import { SettingsGitHub } from './settings/SettingsGitHub.tsx';
import { SettingsDevices } from './settings/SettingsDevices.tsx';
import { SettingsRemote } from './settings/SettingsRemote.tsx';
import { SettingsModels } from './settings/SettingsModels.tsx';
import { SettingsPolyforge } from './settings/SettingsPolyforge.tsx';
import type { PolyforgeTab } from './settings/SettingsPolyforge.tsx';
import { SettingsShell } from './settings/SettingsShell.tsx';
import { SettingsTiers } from './settings/SettingsTiers.tsx';
import { SettingsWorkstations } from './settings/SettingsWorkstations.tsx';
import { workstationsBridge } from './client-workstations.ts';
import type { SettingsPreferences, SettingsSessionFilter, SettingsViewProps } from './settings/types.ts';
import { hideRules, maxRecentDays, recentDays } from './session-filter.ts';
import { defaultPreferences, rangePreferences, uiFontSizeKey } from './shell-preferences.ts';
import { useHighDpi } from './screen-density.ts';
import type { RangePreference } from './shell-preferences.ts';
import { InlineField, InlineRange, InlineSelect, InlineStatus, InlineSwitch, useInstant } from './settings/inline.tsx';
import { Button, choices, Icon, PageHead, SectionHead, useSettingsAction } from './settings/ui.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { SettingsOnboarding } from './settings/SettingsOnboarding.tsx';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';

const categories = [
  ['general', '常规', 'settings'], ['models', 'Harness', 'terminal'], ['tiers', '能力档', 'flow'], ['polyforge', 'Polyforge', 'grid'],
] as const;
const generalSections = [
  ['appearance', '外观', 'moon'], ['preferences', '使用偏好', 'settings'],
  ['workstation', '主机', 'computer'], ['github', 'GitHub', 'link'], ['remote', '对外访问', 'phone'], ['environment', '开发环境', 'terminal'], ['onboarding', '入门与演示', 'spark'],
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
    initialPage === 'cells' || initialPage === 'projects' || initialPage === 'workspaces' ? 'polyforge' : 'general');
  const [general, setGeneral] = useState<GeneralSection>(initialPage === 'workstation' ? 'workstation' : 'appearance');
  const [polyTab, setPolyTab] = useState<PolyforgeTab>(initialPage === 'projects' || initialPage === 'workspaces' ? initialPage : 'cells');
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const [message, setMessage] = useState('');
  const feedback = useMemo<SettingsFeedback>(() => ({ notify: setMessage }), []);
  // Where a page's changes are written (SETFIX C1). Most act on the shown host; 外观 and 使用偏好 are its client state
  // (client-state.ts: another host keeps its own, every device on this one shares it); Polyforge → 项目 is AIHub's, shared
  // by the team (workstation/service/projects.ts); 入门与演示 writes nothing.
  const clientScope = page === 'general' && general === 'onboarding';
  const teamScope = page === 'polyforge' && polyTab === 'projects';
  const workstationName = workstation ? (workstation.local && workstation.name !== '本机' ? `本机 · ${workstation.name}` : workstation.name) : '未连接';
  // The read state atop a page is that page's own read (SETFIX C4): Harness reads the host's settings, its session
  // defaults and model connections; 主机 and 能力档 the host's settings; the rest read their own data in place.
  const pageRead = page === 'models' ? { loading: props.settingsLoading, error: props.settingsError }
    : page === 'tiers' || (page === 'general' && general === 'workstation') ? props.polyforgeSettingsRead : undefined;
  const generalScope = general === 'appearance' || general === 'preferences' ? '保存在当前主机上，打开这台主机的各设备共用。'
    : general === 'onboarding' ? '作用于所有主机。'
    // The Mac app keeps its hosts' names, addresses and keys (remote-workstations.ts); a browser's sign-out is its own.
    : general === 'workstation' && workstationsBridge() ? '名称、地址、密钥与主机列表只记在这台 Mac 上，其余作用于当前主机。'
    : general === 'workstation' && props.onSignOut ? '「退出登录」只退出此浏览器，其余作用于当前主机。'
    : '仅作用于当前主机。';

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
        <p className="pf-settings-scope"><Icon name={clientScope ? 'settings' : teamScope ? 'grid' : 'computer'} />
          {clientScope ? '所有主机' : teamScope ? 'AIHub / 团队共享' : `主机 / ${workstationName}`}</p>
        {props.issues?.station && <p className="pf-settings-error pf-settings-station-issue" role="note">{props.issues.station}</p>}
        {pageRead && (pageRead.loading || pageRead.error) && <div className="pf-settings-read-state">
          {pageRead.loading && <p className="pf-settings-muted" role="status">正在读取主机设置…</p>}
          {pageRead.error && <p className="pf-settings-error" role="alert">{pageRead.error}</p>}
          {pageRead.error && props.onRefreshSettings && <Button onClick={() => void props.onRefreshSettings?.()}>重试</Button>}
        </div>}
        <SettingsFeedbackContext value={feedback}>
        <section className="pf-settings-harness-page" aria-label="Harness 设置" hidden={page !== 'models'} key={`${workstation?.id ?? ''}-${Boolean(props.claudeLoginEnabled)}`}>
          <SettingsModels props={props} active={page === 'models'} claudePanel={(onAuthenticated, shown) => <ClaudeLogin
            active={page === 'models' && shown} hidden={!shown} enabled={Boolean(props.claudeLoginEnabled)} onAuthenticated={onAuthenticated} />} />
        </section>
        {page === 'general' && <section aria-label="常规设置">
          <PageHead title="常规" description={generalScope} />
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
        {page === 'tiers' && <section aria-label="能力档设置" key={`tiers-${workstation?.id}`}><SettingsTiers props={props}
          onOpenHarness={() => navigate('models')} /></section>}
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

const daysProblem = (value: string) =>
  /^\d+$/.test(value) && recentDays(Number(value)) !== undefined ? undefined : `请填写 0–${maxRecentDays} 的整数天数。`;

/** The sidebar's session filter, each value saved in place (see ../session-filter.ts). */
function SessionFilterRows({ filter, onChange }: { filter: SettingsSessionFilter; onChange?: SettingsViewProps['onChangeSessionFilter'] }) {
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
// 雾青 (pi-web's mist) after 浅色, as pi-web lists a light palette after its light theme.
const themeChoices = [['system', '跟随系统'], ['light', '浅色'], ['mist', '雾青'], ['dark', '深色']] as const;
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
  const highDpi = useHighDpi();
  // Each control applies on change and shows its own refusal.
  const save = onChangePreferences && ((patch: Partial<SettingsPreferences>) => onChangePreferences(patch));
  // A slider row's props for a preference kept as its digits: its range, its default for ↺, and its value as a number.
  const range = (key: RangePreference) => ({
    ...rangePreferences[key], reset: Number(defaultPreferences[key]), value: prefs?.[key] === undefined ? undefined : Number(prefs[key]),
    onChange: save && prefs?.[key] !== undefined ? (value: number) => save({ [key]: `${value}` }) : undefined,
  });
  return <>
    {section === 'appearance' && <>
      <ThemeOptions value={prefs?.theme} onChange={save && (theme => save({ theme }))} />
      <section className="pf-settings-group">
        <SectionHead title="字体与排版" />
        {/* One value for each kind of screen: the one this window is on shows, and the slider follows it to another. */}
        <InlineRange key={uiFontSizeKey(highDpi)} label="界面字号" {...range(uiFontSizeKey(highDpi))}
          description={`侧栏、设置等界面文字；当前为${highDpi ? '高清屏' : '普通屏'}，两类屏幕分别记住。`} />
        <InlineRange label="对话字号" {...range('chatFontSize')} />
        <InlineSelect label="会话宽度" value={prefs?.chatContentWidth} options={widths}
          onChange={save && prefs?.chatContentWidth !== undefined ? value => save({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }) : undefined} />
      </section>
    </>}
    {section === 'preferences' && <>
      <SectionHead title="对话" />
      {/* The desktop's: a phone always breaks the line on Enter and sends with the button (owner 2026-12-05). */}
      <InlineSelect label="发送快捷键" description="手机上回车总是换行，用发送按钮发送。" value={prefs?.chatSendKey} options={shortcuts}
        onChange={save && prefs?.chatSendKey !== undefined ? value => save({ chatSendKey: value as SettingsPreferences['chatSendKey'] }) : undefined} />
      <InlineRange label="窗格最小宽度" description="桌面分屏放不下时可左右滚动。" {...range('paneMinWidth')} />
      <section className="pf-settings-group"><SectionHead title="侧栏" />
        <InlineSwitch label="紧凑列表" description="缩小行高，一屏显示更多。" checked={prefs?.compact ?? false}
          onChange={save && prefs?.compact !== undefined ? compact => save({ compact }) : undefined} />
        {props.sessionFilter && <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />}
      </section>
      {/* The Shell panel's terminals, last: the largest group, and the one that grows (自定义字体). */}
      <SettingsShell props={props} />
    </>}
    {section === 'workstation' && <SettingsWorkstations props={props} />}
    {section === 'github' && <SettingsGitHub enabled={Boolean(props.workstation?.connected)} />}
    {section === 'remote' && <>
      <SettingsRemote enabled={Boolean(props.workstation?.connected)} />
      <SettingsDevices enabled={Boolean(props.workstation?.connected)} />
    </>}
    {section === 'environment' && <SettingsEnvironment enabled={Boolean(props.workstation?.connected)} />}
    {section === 'onboarding' && <>
      <SectionHead title="入门与演示" />
      <div className="pf-settings-row"><span>首次使用<small>从连接主机到打开第一个会话。</small></span>
        <Button icon={<Icon name="arrow" />} disabled={!onOpenOnboarding || action.pending}
          onClick={() => onOpenOnboarding && void action.run(() => onOpenOnboarding())}>打开引导</Button>
      </div>
    </>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
  </>;
}
