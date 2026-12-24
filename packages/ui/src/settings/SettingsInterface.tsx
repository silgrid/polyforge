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
import { AddRow, GroupField, InlineField, InlineRadio, InlineRange, InlineSelect, InlineStatus, InlineSwitch, RemoveButton, useInstant } from '@polyforge/ui/kit/components';
import { Button, choices, HelpTip, Icon, ObjectPage, ScrollList, SettingBlock, SettingRow, SettingsSection, useSettingsAction } from '@polyforge/ui/kit/components';
import './settings-interface.css';

// 设置 › 界面: 外观, 使用偏好 and 终端. Their values are the shown host's client state (client-state.ts: every device
// opening this host shares them, another host keeps its own), so each section says 此主机. Choices of up to four short
// options are segments, the interface's font sizes sliders, a long list (fonts) a drop-down.

type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

const SegmentedRow = ({ label, help, ...radio }: { label: string; help?: string } & Omit<ComponentProps<typeof InlineRadio>, 'label' | 'layout'>) =>
  <SettingRow label={label} help={help}><InlineRadio label={label} layout="bare" {...radio} /></SettingRow>;
const daysProblem = (value: string) =>
  /^\d+$/.test(value) && recentDays(Number(value)) !== undefined ? undefined : `请填写 0–${maxRecentDays} 的整数天数。`;

const wholeIn = ({ min, max, step = 1 }: { min: number; max: number; step?: number }) => (value: string) =>
  /^\d+$/.test(value) && +value >= min && +value <= max && (+value - min) % step === 0 ? undefined : `请填写 ${min}–${max} 的整${step === 10 ? '十' : ''}数。`;

/** The sidebar's session filter, each value saved in place (see ../session-filter.ts). */
function SessionFilterRows({ filter, onChange }: { filter: SettingsSessionFilter; onChange?: SettingsViewProps['onChangeSessionFilter'] }) {
  const rules = filter.hideRules;
  const removing = useSettingsAction();
  return <>
    <SettingRow className="pf-recent-days" label="只显示最近几天">
      <InlineField label="只显示最近几天" layout="bare" value={filter.recentDays ? String(filter.recentDays) : ''} placeholder="不限" inputMode="numeric"
        validate={value => value ? daysProblem(value) : undefined} onSave={onChange && (value => onChange({ recentDays: Number(value) }))} />
    </SettingRow>
    <SettingRow label="显示已隐藏的会话">
      <InlineSwitch label="显示已隐藏的会话" layout="bare" checked={filter.showFiltered}
        onChange={onChange && (showFiltered => onChange({ showFiltered }))} />
    </SettingRow>
    {rules.length > 0 && <ScrollList>{rules.map(rule => <SettingRow key={rule} label={`隐藏含「${rule}」的会话`}>
      {onChange && <RemoveButton label={`删除规则 ${rule}`} disabled={removing.pending}
        onClick={() => void removing.run(async () => { await onChange({ hideRules: rules.filter(item => item !== rule) }); })} />}
    </SettingRow>)}</ScrollList>}
    {removing.error && <SettingBlock><p className="pf-settings-error" role="alert">{removing.error}</p></SettingBlock>}
    {onChange && <AddRow label="添加隐藏规则" values={{ word: '' }} onSave={({ word }) => onChange({ hideRules: hideRules([...rules, word]) })}>
      <GroupField name="word" label="关键词" layout="bare" placeholder="关键词" validate={word => !word.trim() ? '填关键词' : hideRules([...rules, word]).length > rules.length ? undefined : '已有这条规则，或规则已满'} />
    </AddRow>}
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
  return <ObjectPage title="外观">
    {phone && <SettingsSection title="主题">
      <SettingBlock><ThemeOptions value={prefs?.theme} onChange={save && (theme => save({ theme }))} /></SettingBlock>
    </SettingsSection>}
    <SettingsSection title={phone ? '字号' : '主题与字号'} className="pf-set-untitled">
      {!phone && <SegmentedRow label="主题" value={prefs?.theme} options={choices(themeChoices)}
        onChange={save && (theme => save({ theme: theme as ThemeChoice }))} />}
      {/* One value for each kind of screen: the one this window is on shows, and the slider follows it to another. */}
      <SettingRow label="界面字号" help={phone && `侧栏、设置等界面文字；当前为${highDpi ? '高清屏' : '普通屏'}，两类屏幕分别记住。`}>
        <InlineRange layout="bare" key={uiFontSizeKey(highDpi)} label="界面字号" {...range(uiFontSizeKey(highDpi))} />
      </SettingRow>
      <SettingRow label="对话字号"><InlineRange layout="bare" label="对话字号" {...range('chatFontSize')} /></SettingRow>
    </SettingsSection>
    <SettingsSection title="布局" className="pf-set-untitled">
      {/* A phone's session is the screen's width, and it has no split panes. */}
      {!phone && <>
        <SegmentedRow label="会话宽度" value={prefs?.chatContentWidth} options={widths}
          onChange={when('chatContentWidth', (value: string) => save!({ chatContentWidth: value as SettingsPreferences['chatContentWidth'] }))} />
        <SettingRow label="窗格最小宽度">
          <InlineField label="窗格最小宽度" layout="bare" value={prefs?.paneMinWidth ?? ''} inputMode="numeric" validate={wholeIn(rangePreferences.paneMinWidth)}
            onSave={when('paneMinWidth', (value: string) => save!({ paneMinWidth: value as SettingsPreferences['paneMinWidth'] }))} />
        </SettingRow>
      </>}
      <SettingRow label="紧凑列表" help={phone && '抽屉里的工作空间行和会话行缩到 36 px，一屏显示更多。'}>
        <InlineSwitch label="紧凑列表" layout="bare" checked={prefs?.compact ?? false}
          onChange={when('compact', (compact: boolean) => save!({ compact }))} />
      </SettingRow>
    </SettingsSection>
  </ObjectPage>;
}

/** 入门's steps, in order: what each is and its button. */
const onboardingSteps = [
  { id: 'workstation', title: '连接主机', action: '添加或切换主机' },
  { id: 'connection', title: '连接账号或 API', action: '管理连接' },
  { id: 'session', title: '打开第一个会话', action: '新建会话' },
] as const satisfies readonly { id: SettingsOnboardingStep; title: string; action: string }[];

/**
 * 入门: the steps to a first session not done yet, each a row with its way there; none left, no section. The first two
 * go to their page in 设置; the last closes 设置 and starts a session, once a host is connected.
 */
function Onboarding({ props, navigate }: { props: SettingsViewProps; navigate: Navigate }) {
  const { onboarding: done, onNewSession } = props;
  const go: Record<SettingsOnboardingStep, (() => void) | undefined> = {
    workstation: () => navigate('workstation'), connection: () => navigate('models', { section: 'auth' }),
    session: onNewSession && (() => void onNewSession()),
  };
  const left = onboardingSteps.filter(step => !done?.[step.id]);
  return left.length > 0 && <SettingsSection title="入门">
    {left.map(({ id, title, action }) => <SettingRow key={id} label={title}>
      <Button size="small" icon={<Icon name="arrow" />} disabled={!go[id]} onClick={go[id]}>{action}</Button>
    </SettingRow>)}
  </SettingsSection>;
}

export function PreferencesPage({ props, navigate, updateChannel }: {
  props: SettingsViewProps; navigate: Navigate; updateChannel?: ReactNode;
}) {
  const { prefs, save, when } = usePreferences(props);
  return <ObjectPage title="使用偏好">
    <SettingsSection title="对话">
      <SegmentedRow label="发送" value={prefs?.chatSendKey} options={shortcuts}
        onChange={when('chatSendKey', (value: string) => save!({ chatSendKey: value as SettingsPreferences['chatSendKey'] }))} />
      <SettingRow label="显示思考过程">
        <InlineSwitch label="显示思考过程" layout="bare" checked={prefs?.chatShowThinking ?? true}
          onChange={when('chatShowThinking', (chatShowThinking: boolean) => save!({ chatShowThinking }))} />
      </SettingRow>
    </SettingsSection>
    {props.sessionFilter && <SettingsSection title="侧栏">
      <SessionFilterRows filter={props.sessionFilter} onChange={props.onChangeSessionFilter} />
    </SettingsSection>}
    {updateChannel}
    <Onboarding props={props} navigate={navigate} />
  </ObjectPage>;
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

/** How a terminal looks with the values above: its colours, font, size and cursor. */
function TerminalPreview({ prefs, page }: { prefs: SettingsPreferences; page: Theme }) {
  const { colors } = terminalTheme(prefs.terminalTheme ?? 'default', page);
  const font = prefs.terminalFont ?? 'system';
  return <pre className="pf-terminal-preview" aria-hidden="true" style={{ background: colors.background, color: colors.foreground,
    fontFamily: font === 'custom' ? prefs.terminalFontCustom : terminalFonts[font][1], fontSize: prefs.terminalFontSize }}>
    <span style={{ color: colors.green }}>~/app</span> $ ls{'\n'}<span style={{ color: colors.blue }}>src/</span>  README.md{'\n'}<span style={{ color: colors.green }}>~/app</span> $ <i
      data-cursor={prefs.terminalCursorStyle} data-blink={prefs.terminalCursorBlink || undefined} style={{ color: colors.cursor }} />
  </pre>;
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
  const phone = usePhone();
  const history = <SettingRow label="历史行数" help={phone && `每个终端保留 ${scrollbackRange.min}–${scrollbackRange.max} 行`}>
    <InlineField label="历史行数" layout="bare" value={String(prefs?.terminalScrollback ?? '')} inputMode="numeric" validate={scrollbackProblem}
      onSave={write && (value => write({ terminalScrollback: Number(value) }))} />
  </SettingRow>;
  const cursor = <>
    <SegmentedRow label={phone ? '光标样式' : '光标'} value={prefs?.terminalCursorStyle} options={cursorStyles}
      onChange={write && (value => write({ terminalCursorStyle: value as SettingsPreferences['terminalCursorStyle'] }))} />
    <SettingRow label="光标闪烁">
      <InlineSwitch label="光标闪烁" layout="bare" checked={prefs?.terminalCursorBlink ?? false}
        onChange={write && (terminalCursorBlink => write({ terminalCursorBlink }))} />
    </SettingRow>
  </>;
  return <ObjectPage title="终端">
    <SettingsSection title="终端面板" className="pf-set-untitled">
      {phone && <>{history}{cursor}</>}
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
        {phone ? <InlineRange layout="bare" label="字号" {...terminalFontSizes} step={1} reset={defaultPreferences.terminalFontSize} value={prefs?.terminalFontSize}
          onChange={write && (value => write({ terminalFontSize: value }))} />
          : <InlineField label="字号" layout="bare" value={String(prefs?.terminalFontSize ?? '')} inputMode="numeric" validate={wholeIn(terminalFontSizes)}
            onSave={write && (value => write({ terminalFontSize: Number(value) }))} />}
      </SettingRow>
      {phone ? <SettingBlock className="pf-terminal-themes-block">
        <div className="pf-set-row-label"><span>主题</span><HelpTip controlId={themeId}>跟随界面：浅色、雾青界面用 GitHub Light，深色界面用默认。</HelpTip></div>
        <TerminalThemeOptions id={themeId} value={prefs?.terminalTheme} page={page} onChange={write && (terminalTheme => write({ terminalTheme }))} />
      </SettingBlock> : <>
        {cursor}{history}
        <SettingRow label="主题"><InlineSelect label="主题" layout="bare" value={prefs?.terminalTheme} options={choices(terminalThemeChoices)}
          onChange={write && (value => write({ terminalTheme: value as TerminalThemeChoice }))} /></SettingRow>
      </>}
    </SettingsSection>
    {!phone && prefs && <TerminalPreview prefs={prefs} page={page} />}
  </ObjectPage>;
}
