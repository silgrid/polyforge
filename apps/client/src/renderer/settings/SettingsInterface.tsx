import type { SettingsPreferences, SettingsSessionFilter, SettingsViewProps } from './types.ts';
import { hideRules, maxRecentDays, recentDays } from '../session-filter.ts';
import { defaultPreferences, rangePreferences, uiFontSizeKey } from '../shell-preferences.ts';
import type { RangePreference } from '../shell-preferences.ts';
import { useHighDpi } from '../screen-density.ts';
import { InlineField, InlineRange, InlineSelect, InlineStatus, InlineSwitch, useInstant } from './inline.tsx';
import { SettingsShell } from './SettingsShell.tsx';
import { Button, choices, Icon, PageHead, Row, Section, useSettingsAction } from './ui.tsx';

// 设置 › 界面: 外观, 使用偏好 and 终端. Their values are the shown host's client state (client-state.ts: every device
// opening this host shares them, another host keeps its own), so each section says 此主机.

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
    <legend className="pf-settings-sr">主题</legend>
    {themeChoices.map(([choice, label]) => <label key={choice}>
      <input className="pf-settings-sr" type="radio" name="pf-settings-theme" checked={theme.value === choice}
        onChange={() => theme.change(choice)} />
      <span className="pf-settings-theme-swatch" data-swatch={choice} aria-hidden="true"><span><i /><i /><i /></span></span>
      <span>{label}</span>
    </label>)}
    <InlineStatus phase={theme.phase} />
    {theme.error && <p className="pf-settings-error pf-inline-error" role="alert">{theme.error}</p>}
  </fieldset>;
}

/** A preference's change: written through App (its ✓ waits for the host to store it); undefined while unknown. */
function usePreferences(props: SettingsViewProps) {
  const { preferences: prefs, onChangePreferences } = props;
  const save = onChangePreferences && ((patch: Partial<SettingsPreferences>) => onChangePreferences(patch));
  // A slider row's props for a preference kept as its digits: its range, its default for ↺, and its value as a number.
  const range = (key: RangePreference) => ({
    ...rangePreferences[key], reset: Number(defaultPreferences[key]), value: prefs?.[key] === undefined ? undefined : Number(prefs[key]),
    onChange: save && prefs?.[key] !== undefined ? (value: number) => save({ [key]: `${value}` }) : undefined,
  });
  return { prefs, save, range };
}

export function AppearancePage({ props }: { props: SettingsViewProps }) {
  const { prefs, save, range } = usePreferences(props);
  const highDpi = useHighDpi();
  return <>
    <PageHead title="外观" />
    <Section title="主题" scope="host">
      <ThemeOptions value={prefs?.theme} onChange={save && (theme => save({ theme }))} />
    </Section>
    <Section title="字体与排版" scope="host">
      {/* One value for each kind of screen: the one this window is on shows, and the slider follows it to another. */}
      <InlineRange key={uiFontSizeKey(highDpi)} label="界面字号" {...range(uiFontSizeKey(highDpi))}
        description={`侧栏、设置等界面文字；当前为${highDpi ? '高清屏' : '普通屏'}，两类屏幕分别记住。`} />
      <InlineRange label="对话字号" {...range('chatFontSize')} />
      <InlineSelect label="会话宽度" value={prefs?.chatContentWidth} options={widths}
        onChange={save && prefs?.chatContentWidth !== undefined ? value => save({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }) : undefined} />
    </Section>
  </>;
}

export function PreferencesPage({ props }: { props: SettingsViewProps }) {
  const { prefs, save, range } = usePreferences(props);
  const { onOpenOnboarding } = props;
  const action = useSettingsAction();
  return <>
    <PageHead title="使用偏好" />
    <Section title="对话" scope="host">
      {/* The desktop's: a phone always breaks the line on Enter and sends with the button (owner 2026-12-05). */}
      <InlineSelect label="发送快捷键" description="手机上回车总是换行，用发送按钮发送。" value={prefs?.chatSendKey} options={shortcuts}
        onChange={save && prefs?.chatSendKey !== undefined ? value => save({ chatSendKey: value as SettingsPreferences['chatSendKey'] }) : undefined} />
      <InlineRange label="窗格最小宽度" description="桌面分屏放不下时可左右滚动。" {...range('paneMinWidth')} />
    </Section>
    <Section title="侧栏" scope="host">
      <InlineSwitch label="紧凑列表" description="缩小行高，一屏显示更多。" checked={prefs?.compact ?? false}
        onChange={save && prefs?.compact !== undefined ? compact => save({ compact }) : undefined} />
      {props.sessionFilter && <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />}
    </Section>
    <Section title="入门与演示">
      <Row label="首次使用" help="从连接主机到打开第一个会话。" error={action.error}>
        <Button icon={<Icon name="arrow" />} disabled={!onOpenOnboarding || action.pending}
          onClick={() => onOpenOnboarding && void action.run(() => onOpenOnboarding())}>打开引导</Button>
      </Row>
    </Section>
  </>;
}

/** The Shell panel's terminals (SettingsShell). */
export function TerminalPage({ props }: { props: SettingsViewProps }) {
  return <>
    <PageHead title="终端" />
    <SettingsShell props={props} />
  </>;
}
