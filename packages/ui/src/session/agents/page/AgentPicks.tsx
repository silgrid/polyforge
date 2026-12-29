import { useRef } from 'react';
import type { ReactNode } from 'react';
import { effortLabel, harnessEfforts, harnessLabel } from '@polyforge/contract';
import type { AgentPicks as Picks, ModelRef } from '@polyforge/contract';
import { InlineSelect, InlineSwitch } from '@polyforge/ui/kit/components';
import type { SettingsChoice } from '@polyforge/ui/kit/components';
import { claudeModelName, connectionName } from '../../../models/index.ts';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';

const follow: SettingsChoice = { value: '', label: '跟随主机设置' };
const harnesses = ['claude', 'pi', 'codex', 'antigravity'] as const;
const valueOf = ({ id, provider }: ModelRef) => JSON.stringify(provider ? { id, provider } : { id });
const nameOf = (name: string, provider?: string, providerName?: string) =>
  provider ? `${name} · ${connectionName(provider, providerName)}` : name;

export function AgentPicks({ agent, harnessCatalogs, sessionDefaults, onChange }: {
  agent: Picks; harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[];
  onChange: (picks: Picks) => Promise<unknown>;
}) {
  const { harness, model, effort, access } = agent;
  const saving = useRef<Picks>(undefined);
  async function change(next: (picks: Picks) => Picks) {
    const picks = next(saving.current ?? { harness, model, effort, access });
    saving.current = picks;
    try { await onChange(picks); }
    finally { if (saving.current === picks) saving.current = undefined; }
  }

  const models = (harness && harnessCatalogs?.[harness]) ?? [];
  const defaults = sessionDefaults?.find(row => harness ? row.harness === harness : harnesses.some(id => id === row.harness) && row.permission?.presets.length);
  const effortsOf = (value?: string) => !harness ? []
    : value ? models.find(row => valueOf(row) === value)?.efforts?.filter(level => harnessEfforts[harness].includes(level)) ?? []
      : defaults?.effortOptions?.flatMap(option => option.value || []) ?? [];
  const chosen = model && valueOf(model);
  const efforts = effortsOf(chosen);
  const modelOptions = [follow, ...models.map(row => ({ value: valueOf(row), label: nameOf(row.name, row.provider, row.providerName) }))];
  if (model && !modelOptions.some(option => option.value === chosen)) {
    modelOptions.push({ value: valueOf(model), label: `${nameOf(claudeModelName(model.id) ?? model.id, model.provider)}${harnessCatalogs ? '（已保存，目录未报告）' : ''}` });
  }
  const levels = effort && !efforts.includes(effort) ? [...efforts, effort] : efforts;
  const presets = defaults?.permission?.presets ?? [];
  const refused = harness ? presets.filter(preset => !preset.available) : [];
  const accessOptions = [follow, ...presets.map(preset => refused.includes(preset)
    ? { value: preset.id, label: `${preset.label}（本机不可用）`, disabled: true } : { value: preset.id, label: preset.label })];
  if (access && !sessionDefaults) accessOptions.push({ value: access, label: '正在读取…' });

  return <div className="agents-picks">
    <Pick label="Harness" value={harness} options={[follow, ...harnesses.map(value => ({ value, label: harnessLabel(value) }))]}
      hint={!harness && '先选定 Harness，才能选模型和 Effort。'}
      onChange={value => change(({ access }) => ({ harness: harnesses.find(item => item === value), access }))} />
    <Pick label="模型" value={chosen} options={modelOptions} disabled={!harness}
      onChange={value => change(picks => ({ ...picks, model: value ? JSON.parse(value) as ModelRef : undefined,
        effort: picks.effort && effortsOf(value).includes(picks.effort) ? picks.effort : undefined }))} />
    <Pick label="Effort" value={effort} options={[follow, ...levels.map(value => ({ value, label: effortLabel(value) }))]} disabled={!levels.length}
      hint={harness && !harnessEfforts[harness].length ? `${harnessLabel(harness)} 没有单独的 Effort，强弱在模型名里选。` : model ? !effort && '选了模型时，由 Harness 自己定。' : harness && !levels.length && '先选定模型，才能选 Effort。'}
      onChange={value => change(picks => ({ ...picks, effort: value || undefined }))} />
    <Pick label="权限" value={access} options={accessOptions}
      hint={[presets.find(preset => preset.id === access)?.description, ...refused.map(preset => `${preset.label}：${preset.reason}`)]
        .filter(Boolean).map(line => <span key={line}>{line}</span>)}
      onChange={value => change(picks => ({ ...picks, access: value || undefined }))} />
  </div>;
}

function Pick({ label, value = '', options, hint, disabled, onChange }: {
  label: string; value?: string; options: SettingsChoice[]; hint?: ReactNode; disabled?: boolean; onChange: (value: string) => Promise<void>;
}) {
  return <div className="desktop-field">
    <span className="desktop-field-label" aria-hidden="true">{label}</span>
    <InlineSelect layout="bare" label={label} value={value} options={options} disabled={disabled} onChange={onChange} />
    {hint && <small className="desktop-field-hint">{hint}</small>}
  </div>;
}

export function ShareSwitch(props: { checked: boolean; onChange: (shared: boolean) => Promise<void> }) {
  return <InlineSwitch {...props} className="agents-share" label="公开给队友" description="用它开的会话，队友能找到、能写信，也看得到它在不在忙。给它写信的人还能看到处理那封信时的最新一句话，别的对话看不到。" />;
}
