import { useId, useState } from 'react';
import type { ComponentProps, CSSProperties, ReactNode } from 'react';
import type { SettingsOnboardingStep, SettingsPage, SettingsSessionFilter, SettingsTarget, SettingsViewProps } from '../kit/settings/types.ts';
import type { SettingsPreferences } from '@polyforge/ui/kit/state';
import { hideRules, maxRecentDays, recentDays } from '@polyforge/ui/kit/browser';
import { defaultPreferences, fontStackProblem, rangePreferences, scrollbackProblem, scrollbackRange, terminalFonts, terminalFontSizes,
  uiFontSizeKey } from '@polyforge/ui/kit/state';
import type { RangePreference, TerminalFont } from '@polyforge/ui/kit/state';
import { usePhone } from '@polyforge/ui/kit/browser';
import { useHighDpi } from '@polyforge/ui/kit/browser';
import { ansiKeys, terminalTheme, terminalThemeChoices } from '@polyforge/ui/kit/state';
import type { TerminalThemeChoice } from '@polyforge/ui/kit/state';
import { themeChoices, useResolvedTheme } from '@polyforge/ui/kit/theme';
import type { Theme } from '@polyforge/ui/kit/theme';
import { InlineField, InlineRadio, InlineRange, InlineSelect, InlineStatus, InlineSwitch, useInstant } from '@polyforge/ui/kit/components';
import { Button, choices, HelpTip, Icon, PageBody, PageHead, SettingBlock, SettingRow, SettingsSection, StatusBadge } from '@polyforge/ui/kit/components';

// 设置 › 界面: 外观, 使用偏好 and 终端. Their values are the shown host's client state (client-state.ts: every device
// opening this host shares them, another host keeps its own), so each section says 此主机. Choices of up to four short
// options are segments, font sizes and widths are sliders, a long list (fonts) a drop-down (inventory C10).

type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

const SegmentedRow = ({ label, help, ...radio }: { label: string; help?: string } & Omit<ComponentProps<typeof InlineRadio>, 'label' | 'layout'>) =>
  <SettingRow label={label} help={help}><InlineRadio label={label} layout="bare" {...radio} /></SettingRow>;
const daysProblem = (value: string) =>
  /^\d+$/.test(value) && recentDays(Number(value)) !== undefined ? undefined : `请填写 0–${maxRecentDays} 的整数天数。`;

/** The sidebar's session filter, each value saved in place (see ../session-filter.ts). */
function SessionFilterRows({ filter, onChange }: { filter: SettingsSessionFilter; onChange?: SettingsViewProps['onChangeSessionFilter'] }) {
  return <>
    <SettingRow label="隐藏规则" help="每行一个关键词（Shift+Enter 换行），命中名称或首条消息的会话不在侧栏显示。">
      <InlineField label="隐藏规则" layout="bare" multiline mono value={filter.hideRules.join('\n')} placeholder="例如 Execute the pinned skill entry"
        onSave={onChange && (value => onChange({ hideRules: hideRules(value.split('\n')) }))} />
    </SettingRow>
    <SettingRow label="显示已过滤的会话" help="仍列出被隐藏规则命中的会话。">
      <InlineSwitch label="显示已过滤的会话" layout="bare" checked={filter.showFiltered}
        onChange={onChange && (showFiltered => onChange({ showFiltered }))} />
    </SettingRow>
    <SettingRow className="pf-recent-days" label="只显示最近 N 天" help="按最近活动算，0 为不限；已打开的会话总会显示。">
      <InlineField label="只显示最近 N 天" layout="bare" value={String(filter.recentDays)} inputMode="numeric" validate={daysProblem}
        onSave={onChange && (value => onChange({ recentDays: Number(value) }))} />
      <span className="pf-set-value">天</span>
    </SettingRow>
  </>;
}
const widths = choices([['narrow', '窄'], ['moderate', '适度'], ['tiled', '平铺']]);
const shortcuts = choices([['enter', 'Enter'], ['modifier', 'Ctrl / ⌘ + Enter']]);
type ThemeChoice = NonNullable<SettingsPreferences['theme']>;

/** 外观's value in 设置's list on a phone (nav.tsx summary): the theme chosen. */
export const appearanceSummary = (props: SettingsViewProps) =>
  themeChoices.find(([choice]) => choice === props.preferences?.theme)?.[1];
/** 终端's value in 设置's list on a phone: its font size. */
export const terminalSummary = (props: SettingsViewProps) =>
  props.preferences?.terminalFontSize === undefined ? undefined : `字号 ${props.preferences.terminalFontSize}`;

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

/**
 * The preferences and their writes, through App (a ✓ waits for the host to store the value). `when(key, write)` is the
 * write while that value is known, else undefined (its control shows disabled).
 */
function usePreferences(props: SettingsViewProps) {
  const { preferences: prefs, onChangePreferences } = props;
  const save = onChangePreferences && ((patch: Partial<SettingsPreferences>) => onChangePreferences(patch));
  const when = <V,>(key: keyof SettingsPreferences, write: (value: V) => void | Promise<void>) =>
    save && prefs?.[key] !== undefined ? write : undefined;
  // A slider row's props for a preference kept as its digits: its range, its default for ↺, and its value as a number.
  const range = (key: RangePreference) => ({
    ...rangePreferences[key], reset: Number(defaultPreferences[key]), value: prefs?.[key] === undefined ? undefined : Number(prefs[key]),
    onChange: when(key, (value: number) => save!({ [key]: `${value}` })),
  });
  return { prefs, save, when, range };
}

export function AppearancePage({ props }: { props: SettingsViewProps }) {
  const { prefs, save, when, range } = usePreferences(props);
  const highDpi = useHighDpi();
  const phone = usePhone();
  return <PageBody>
    <PageHead title="外观" />
    <SettingsSection title="主题">
      <SettingBlock><ThemeOptions value={prefs?.theme} onChange={save && (theme => save({ theme }))} /></SettingBlock>
    </SettingsSection>
    <SettingsSection title="字号">
      {/* One value for each kind of screen: the one this window is on shows, and the slider follows it to another. */}
      <SettingRow label="界面字号" help={`侧栏、设置等界面文字；当前为${highDpi ? '高清屏' : '普通屏'}，两类屏幕分别记住。`}>
        <InlineRange layout="bare" key={uiFontSizeKey(highDpi)} label="界面字号" {...range(uiFontSizeKey(highDpi))} />
      </SettingRow>
      <SettingRow label="对话字号"><InlineRange layout="bare" label="对话字号" {...range('chatFontSize')} /></SettingRow>
    </SettingsSection>
    <SettingsSection title="布局">
      {/* A phone's session is the screen's width, and it has no split panes. */}
      {!phone && <>
        <SegmentedRow label="会话宽度" value={prefs?.chatContentWidth} options={widths}
          onChange={when('chatContentWidth', (value: string) => save!({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }))} />
        <SettingRow label="窗格最小宽度" help="桌面分屏放不下时可左右滚动。">
          <InlineRange layout="bare" label="窗格最小宽度" {...range('paneMinWidth')} />
        </SettingRow>
      </>}
      <SettingRow label="紧凑列表" help={phone ? '抽屉里的工作空间行和会话行缩到 36 px，一屏显示更多。' : '缩小侧栏的行高，一屏显示更多。'}>
        <InlineSwitch label="紧凑列表" layout="bare" checked={prefs?.compact ?? false}
          onChange={when('compact', (compact: boolean) => save!({ compact }))} />
      </SettingRow>
    </SettingsSection>
  </PageBody>;
}

/** 入门's steps, in order: what each is, where it goes, and its button. */
const onboardingSteps = [
  { id: 'workstation', title: '连接主机', hint: '在本机或远程主机运行 Agent，凭据留在所选主机。', action: '添加或切换主机' },
  { id: 'connection', title: '连接账号或 API', hint: '为 Pi 或 Claude Code 准备一个可用的连接。', action: '管理连接' },
  { id: 'session', title: '打开第一个会话', hint: '选择项目、Agent 和模型，检查能否开始对话。', action: '新建会话' },
] as const satisfies readonly { id: SettingsOnboardingStep; title: string; hint: string; action: string }[];

/**
 * 入门 (inventory S2): the three steps to a first session (then 初始化车道 on a connected host, LanesStep), each a row with its state and its way there. The first two
 * go to their page in 设置; the last closes 设置 and starts a session. A step App knows is done says 已完成.
 */
function Onboarding({ props, navigate }: { props: SettingsViewProps; navigate: Navigate }) {
  const { onboarding: done, onNewSession } = props;
  const go: Record<SettingsOnboardingStep, (() => void) | undefined> = {
    workstation: () => navigate('workstation'), connection: () => navigate('models', { section: 'auth' }),
    session: onNewSession && (() => void onNewSession()),
  };
  return <SettingsSection title="入门">
    {onboardingSteps.map(({ id, title, hint, action }, index) => {
      const disabledReason = go[id] || done?.workstation ? undefined : '连接主机后才能新建会话。';
      return <SettingRow key={id}
        label={<>{index + 1}. {title}{done?.[id] && <> <StatusBadge label="已完成" tone="green" /></>}</>}
        help={hint}>
        {disabledReason && <span className="pf-set-value">{disabledReason}</span>}
        <Button size="small" icon={<Icon name="arrow" />} disabled={!go[id]} onClick={go[id]}>{action}</Button>
      </SettingRow>;
    })}
  </SettingsSection>;
}

export function PreferencesPage({ props, navigate, updateChannel }: {
  props: SettingsViewProps; navigate: Navigate; updateChannel?: ReactNode;
}) {
  const { prefs, save, when } = usePreferences(props);
  return <PageBody>
    <PageHead title="使用偏好" />
    <SettingsSection title="对话">
      {/* The desktop's: a phone always breaks the line on Enter and sends with the button (owner 2026-12-05). */}
      <SegmentedRow label="发送快捷键" help="手机上回车总是换行，用发送按钮发送。" value={prefs?.chatSendKey} options={shortcuts}
        onChange={when('chatSendKey', (value: string) => save!({ chatSendKey: value as SettingsPreferences['chatSendKey'] }))} />
      <SettingRow label="显示思考过程" help="在回复上方显示模型的思考摘要；关闭后只显示「思考中」。">
        <InlineSwitch label="显示思考过程" layout="bare" checked={prefs?.chatShowThinking ?? true}
          onChange={when('chatShowThinking', (chatShowThinking: boolean) => save!({ chatShowThinking }))} />
      </SettingRow>
    </SettingsSection>
    {props.sessionFilter && <SettingsSection title="侧栏">
      <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />
    </SettingsSection>}
    {updateChannel}
    <Onboarding props={props} navigate={navigate} />
  </PageBody>;
}

const cursorStyles = choices([['block', '方块'], ['bar', '竖线'], ['underline', '下划线']]);

/**
 * 主题 in 终端面板: each palette as a small screen in its own colours — a prompt, a listing and its 16 ANSI colours —
 * applied to the running terminals on change. 跟随界面 shows the palette it takes on the page's theme now (`page`).
 */
function TerminalThemeOptions({ value, page, onChange, id }: {
  value?: TerminalThemeChoice; page: Theme; onChange?: (choice: TerminalThemeChoice) => void | Promise<void>; id?: string;
}) {
  const instant = useInstant(value, onChange && ((next?: TerminalThemeChoice) => onChange(next ?? 'default')));
  const name = useId();
  return <fieldset id={id} className="pf-inline-choice pf-terminal-themes" disabled={!instant.enabled}>
    <legend className="pf-settings-sr">主题</legend>
    <div className="pf-terminal-theme-options">
      {terminalThemeChoices.map(([choice, label]) => {
        const { colors } = terminalTheme(choice, page);
        const style = { '--pf-tt-bg': colors.background, '--pf-tt-fg': colors.foreground, '--pf-tt-cursor': colors.cursor,
          '--pf-tt-blue': colors.blue, '--pf-tt-green': colors.green } as CSSProperties;
        return <label key={choice}>
          <input className="pf-settings-sr" type="radio" name={name} checked={instant.value === choice} onChange={() => instant.change(choice)} />
          <span className="pf-terminal-theme-preview" style={style} aria-hidden="true">
            <span><b>~/app</b> $ ls<i /></span>
            <span><em>src/</em> <b>run.sh*</b></span>
            <span className="pf-terminal-theme-ansi">{ansiKeys.map(key => <i key={key} style={{ background: colors[key] }} />)}</span>
          </span>
          <span>{label}</span>
        </label>;
      })}
    </div>
    <InlineStatus phase={instant.phase} />
    {instant.error && <p className="pf-settings-error pf-inline-error" role="alert">{instant.error}</p>}
  </fieldset>;
}
const fonts = [...Object.entries(terminalFonts).map(([value, [label]]) => ({ value, label })), { value: 'custom', label: '自定义' }];

/**
 * 终端: the Shell panel's terminals. Each value applies to the running terminals at once; a new font or size fits them
 * to the panel again, a new 主题 repaints them and the panel. Every value waits for the saved ones to be known.
 */
export function TerminalPage({ props }: { props: SettingsViewProps }) {
  const { prefs, save } = usePreferences(props);
  const write = save && prefs?.terminalScrollback !== undefined ? save : undefined;
  const page = useResolvedTheme(prefs?.theme ?? 'system');
  const themeId = useId();
  return <PageBody>
    <PageHead title="终端" />
    <SettingsSection title="终端面板">
      <SettingRow label="历史行数" help={`每个终端保留 ${scrollbackRange.min}–${scrollbackRange.max} 行`}>
        <InlineField label="历史行数" layout="bare" value={String(prefs?.terminalScrollback ?? '')} inputMode="numeric" validate={scrollbackProblem}
          onSave={write && (value => write({ terminalScrollback: Number(value) }))} />
      </SettingRow>
      <SegmentedRow label="光标样式" value={prefs?.terminalCursorStyle} options={cursorStyles}
        onChange={write && (value => write({ terminalCursorStyle: value as SettingsPreferences['terminalCursorStyle'] }))} />
      <SettingRow label="光标闪烁">
        <InlineSwitch label="光标闪烁" layout="bare" checked={prefs?.terminalCursorBlink ?? false}
          onChange={write && (terminalCursorBlink => write({ terminalCursorBlink }))} />
      </SettingRow>
      <SettingRow label="字体">
        <InlineSelect label="字体" layout="bare" value={prefs?.terminalFont} options={fonts}
          onChange={write && (value => write({ terminalFont: value as TerminalFont }))} />
      </SettingRow>
      {prefs?.terminalFont === 'custom' && <SettingRow label="自定义字体" help="多个字体用逗号分隔；这台电脑没有的字体会退回系统等宽字体。">
        <InlineField label="自定义字体" layout="bare" mono value={prefs.terminalFontCustom ?? ''}
          placeholder={'"Iosevka Term", Menlo'} maxLength={200} validate={fontStackProblem}
          onSave={write && (value => write({ terminalFontCustom: value }))} />
      </SettingRow>}
      <SettingRow label="字号">
        <InlineRange layout="bare" label="字号" {...terminalFontSizes} step={1} reset={defaultPreferences.terminalFontSize} value={prefs?.terminalFontSize}
          onChange={write && (value => write({ terminalFontSize: value }))} />
      </SettingRow>
      <SettingBlock className="pf-terminal-themes-block">
        <div className="pf-set-row-label"><span>主题</span><HelpTip controlId={themeId}>跟随界面：浅色、雾青界面用 GitHub Light，深色界面用默认。</HelpTip></div>
        <TerminalThemeOptions id={themeId} value={prefs?.terminalTheme} page={page} onChange={write && (terminalTheme => write({ terminalTheme }))} />
      </SettingBlock>
    </SettingsSection>
  </PageBody>;
}
