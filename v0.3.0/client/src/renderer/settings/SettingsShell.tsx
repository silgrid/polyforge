import { fontStackProblem, scrollbackProblem, scrollbackRange, terminalFonts, terminalFontSizes } from '../shell-preferences.ts';
import type { TerminalFont } from '../shell-preferences.ts';
import { InlineField, InlineRadio, InlineSelect, InlineSwitch } from './inline.tsx';
import type { SettingsPreferences, SettingsViewProps } from './types.ts';
import { Empty, SectionHead } from './ui.tsx';

const cursorStyles = [{ value: 'block', label: '方块' }, { value: 'bar', label: '竖线' }, { value: 'underline', label: '下划线' }];
const fonts = [...Object.entries(terminalFonts).map(([value, [label]]) => ({ value, label })), { value: 'custom', label: '自定义' }];
const sizes = Array.from({ length: terminalFontSizes.max - terminalFontSizes.min + 1 }, (_, index) => {
  const size = String(terminalFontSizes.min + index);
  return { value: size, label: `${size} px` };
});

/**
 * 设置 → 常规 → Shell: the Shell panel's terminals. Each value is saved with the page's other preferences
 * (client-state) and applies to the running terminals at once; a new font or size fits them to the panel again.
 */
export function SettingsShell({ props }: { props: SettingsViewProps }) {
  const { preferences: prefs, onChangePreferences: save } = props;
  const known = prefs?.terminalScrollback !== undefined;
  return <>
    <SectionHead title="Shell" />
    <InlineField label="历史行数" description={`每个终端保留 ${scrollbackRange.min}–${scrollbackRange.max} 行`}
      value={String(prefs?.terminalScrollback ?? '')} inputMode="numeric" validate={scrollbackProblem}
      onSave={save && known ? value => save({ terminalScrollback: Number(value) }) : undefined} />
    <section className="pf-settings-group"><SectionHead title="光标" />
      <InlineRadio label="光标样式" value={prefs?.terminalCursorStyle} options={cursorStyles}
        onChange={save && known ? value => save({ terminalCursorStyle: value as SettingsPreferences['terminalCursorStyle'] }) : undefined} />
      <InlineSwitch label="光标闪烁" checked={prefs?.terminalCursorBlink ?? false}
        onChange={save && known ? terminalCursorBlink => save({ terminalCursorBlink }) : undefined} />
    </section>
    <section className="pf-settings-group"><SectionHead title="字体" />
      <InlineSelect label="字体" value={prefs?.terminalFont} options={fonts}
        onChange={save && known ? value => save({ terminalFont: value as TerminalFont }) : undefined} />
      {prefs?.terminalFont === 'custom' && <InlineField label="自定义字体" layout="stack" mono value={prefs.terminalFontCustom ?? ''}
        description="多个字体用逗号分隔；这台电脑没有的字体会退回系统等宽字体。"
        placeholder={'"Iosevka Term", Menlo'} maxLength={200} validate={fontStackProblem}
        onSave={save ? value => save({ terminalFontCustom: value }) : undefined} />}
      <InlineSelect label="字号" value={prefs?.terminalFontSize === undefined ? undefined : String(prefs.terminalFontSize)} options={sizes}
        onChange={save && known ? value => save({ terminalFontSize: Number(value) }) : undefined} />
    </section>
    {!save && <Empty>偏好暂未接入{prefs ? '，当前值只读' : ''}</Empty>}
  </>;
}
