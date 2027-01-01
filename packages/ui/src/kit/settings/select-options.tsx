export type SettingsChoice = { value: string; label: string; disabled?: boolean };
export type SettingsChoiceGroup = { label: string; options: readonly SettingsChoice[] };
export type SettingsSelectOption = SettingsChoice | SettingsChoiceGroup;

const isChoiceGroup = (entry: SettingsSelectOption): entry is SettingsChoiceGroup => 'options' in entry;

export const hasChoice = (options: readonly SettingsSelectOption[], value: string | undefined): boolean =>
  options.some(entry => isChoiceGroup(entry) ? entry.options.some(option => option.value === value) : entry.value === value);

export const hasChoices = (options: readonly SettingsSelectOption[]): boolean =>
  options.some(entry => isChoiceGroup(entry) ? entry.options.length > 0 : true);

export function SelectOptions({ options }: { options: readonly SettingsSelectOption[] }) {
  return <>
    {options.map(entry => isChoiceGroup(entry)
      ? <optgroup key={`group:${entry.label}`} label={entry.label}>
        {entry.options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
      </optgroup>
      : <option key={entry.value} value={entry.value} disabled={entry.disabled}>{entry.label}</option>)}
  </>;
}
