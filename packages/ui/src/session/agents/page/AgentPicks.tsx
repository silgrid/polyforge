import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { effortLabel, harnessFacts, harnessLabel } from '@polyforge/contract';
import type { AgentModel, AgentPicks as Picks, ModelRef } from '@polyforge/contract';
import { Button, ErrorDetail, InlineSelect, InlineSwitch, useAction } from '@polyforge/ui/kit/components';
import type { SettingsChoice } from '@polyforge/ui/kit/components';
import { claudeModelName, connectionName } from '../../../models/index.ts';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';

export const follow: SettingsChoice = { value: '', label: '跟随主机设置' };
const harnesses = ['claude', 'pi', 'codex', 'antigravity'] as const;
const valueOf = ({ id, provider }: ModelRef) => JSON.stringify(provider ? { id, provider } : { id });
const nameOf = (name: string, provider?: string, providerName?: string) =>
  provider ? `${name} · ${connectionName(provider, providerName)}` : name;

/** Changes a value saved as a whole: the next change starts from the last one sent, also after the page is left. */
export function useWhole<T>(value: T, save: (value: T) => Promise<unknown>) {
  const latest = useRef(value), saved = useRef(value), sending = useRef(0);
  if (!sending.current) latest.current = saved.current = value;
  return async (next: (value: T) => T) => {
    const mine = latest.current = next(latest.current);
    sending.current++;
    try {
      await save(mine);
      saved.current = mine;
    } catch (error) {
      if (latest.current === mine) latest.current = saved.current;
      throw error;
    } finally { sending.current--; }
  };
}

export type Host = { harnessCatalogs?: SettingsHarnessCatalogs; sessionDefaults?: readonly SettingsHarnessDefaults[] };

export function firstHarness(sessionDefaults: Host['sessionDefaults']) {
  return sessionDefaults?.find(row => harnesses.some(id => id === row.harness) && row.permission?.presets.length);
}

export function defaultsFor(models: readonly AgentModel[] | undefined, sessionDefaults: Host['sessionDefaults']) {
  const harness = models?.[0]?.harness;
  return harness ? sessionDefaults?.find(row => row.harness === harness) : firstHarness(sessionDefaults);
}

export function AgentPicks({ agent, busy, harnessCatalogs, sessionDefaults, onChange }: Host & { agent: Picks; busy: boolean; onChange: (picks: Picks) => Promise<unknown> }) {
  const { models = [], access } = agent, harness = models[0]?.harness;
  const change = useWhole({ models, access }, picks => onChange({ ...picks, models: picks.models.length ? picks.models : undefined }));

  const defaults = defaultsFor(models, sessionDefaults);
  const presets = defaults?.permission?.presets ?? [];
  const refused = harness ? presets.filter(preset => !preset.available) : [];
  const accessOptions = [
    follow,
    ...presets.map(preset => refused.includes(preset)
      ? { value: preset.id, label: `${preset.label}（此主机不可用）`, disabled: true }
      : { value: preset.id, label: preset.label }),
  ];
  if (access && !sessionDefaults) accessOptions.push({ value: access, label: '正在读取…' });

  return <><Setting title="模型" busy={busy}>
    <AgentModels models={models} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} unset="跟随主机：使用第一个已安装的 Harness 及其默认模型。"
      onChange={next => change(picks => ({ ...picks, models: next(picks.models) }))} />
  </Setting><Setting title="能做什么" busy={busy}>
    <Pick label="权限" value={access} options={accessOptions}
      hint={[presets.find(preset => preset.id === access)?.description, ...refused.map(preset => `${preset.label}：${preset.reason}`)]
        .filter(Boolean).map(line => <span key={line}>{line}</span>)}
      onChange={value => change(picks => ({ ...picks, access: value || undefined }))} />
  </Setting></>;
}

export function AgentModels({ models, unset, harnessCatalogs, sessionDefaults, onChange: list }: Host & {
  models: AgentModel[]; unset: string; onChange: (next: (models: AgentModel[]) => AgentModel[]) => Promise<void>;
}) {
  const [adding, setAdding] = useState<number>();
  const listing = useAction();
  const rows: Partial<AgentModel>[] = adding === models.length ? [...models, {}] : models;
  async function choose(at: number, harness: AgentModel['harness']) {
    const usual = sessionDefaults?.find(row => row.harness === harness)?.model ?? '';
    const used = ({ model }: AgentModel) => !model ? usual : model.provider ? JSON.stringify([model.provider, model.id]) : model.id;
    const taken = models.filter((row, other) => other !== at && row.harness === harness).map(used);
    const offered: AgentModel[] = [{ harness }, ...(harnessCatalogs?.[harness] ?? []).map(row => ({ harness, model: JSON.parse(valueOf(row)) as ModelRef }))];
    const free = offered.find(row => !taken.includes(used(row)));
    if (!free) throw new Error(`${harnessLabel(harness)} 没有其他模型可添加。`);
    await list(models => models.toSpliced(at, 1, free));
    setAdding(undefined);
  }
  function remove(at: number) {
    setAdding(undefined);
    if (at < models.length) void listing.run(() => list(models => models.toSpliced(at, 1)));
  }

  return <>
    {rows.length > 0 && <ol className="agents-models">{rows.map((row, at) => {
      const rank = at ? `备用 ${at}` : '首选';
      return <li key={at} aria-label={rank}>
        <header><small>{rank}</small>
          {at > 0 && at < models.length && <Button kind="plain" size="small" aria-label={`上移${rank}`}
            onClick={() => void listing.run(() => list(models => models.toSpliced(at - 1, 2, models[at]!, models[at - 1]!)))}>上移</Button>}
          <Button kind="plain" size="small" aria-label={`删除${rank}`} onClick={() => remove(at)}>删除</Button></header>
        <ModelPicks row={row} harnessCatalogs={harnessCatalogs} sessionDefaults={sessionDefaults} onHarness={harness => choose(at, harness)}
          onChange={next => list(models => models.with(at, next(models[at]!)))} />
      </li>;
    })}</ol>}
    {!rows.length && <p className="agents-note">{unset}</p>}
    {rows.length === models.length && <Button kind="plain" size="small" className="agents-add" disabled={rows.length > 0 && !sessionDefaults} onClick={() => setAdding(models.length)}>{rows.length ? '＋ 加一个备用' : '＋ 选一个模型'}</Button>}
    {listing.error && <ErrorDetail className="desktop-form-error">{listing.error}</ErrorDetail>}
    {rows.length > 0 && <small>启动失败、未登录、额度用完或出错停止时，自动切换下一个。不会切换账号。</small>}
  </>;
}

function ModelPicks({ row: { harness, model, effort }, harnessCatalogs, sessionDefaults, onHarness, onChange }: Host & {
  row: Partial<AgentModel>; onHarness: (harness: AgentModel['harness']) => Promise<void>; onChange: (next: (row: AgentModel) => AgentModel) => Promise<void>;
}) {
  const models = (harness && harnessCatalogs?.[harness]) ?? [];
  const defaults = sessionDefaults?.find(row => row.harness === harness);
  const effortsOf = (value?: string) => !harness ? []
    : value ? models.find(row => valueOf(row) === value)?.efforts?.filter(level => harnessFacts[harness].efforts.includes(level)) ?? []
      : defaults?.effortOptions?.flatMap(option => option.value || []) ?? [];
  const chosen = model && valueOf(model);
  const efforts = effortsOf(chosen);
  const modelOptions = [follow, ...models.map(row => ({ value: valueOf(row), label: nameOf(row.name, row.provider, row.providerName) }))];
  if (model && !modelOptions.some(option => option.value === chosen)) {
    modelOptions.push({ value: valueOf(model), label: `${nameOf(claudeModelName(model.id) ?? model.id, model.provider)}${harnessCatalogs ? '（已保存，目录未报告）' : ''}` });
  }
  const levels = effort && !efforts.includes(effort) ? [...efforts, effort] : efforts;
  return <div className="agents-model">
    <Pick label="Harness" value={harness} placeholder="选一个" options={harnesses.map(value => ({ value, label: harnessLabel(value) }))}
      hint={!harness && '先选定 Harness，才能选模型和 Effort。'} onChange={value => onHarness(value as AgentModel['harness'])} />
    <Pick label="模型" value={chosen} options={modelOptions} disabled={!harness}
      onChange={value => onChange(row => ({ ...row, model: value ? JSON.parse(value) as ModelRef : undefined,
        effort: row.effort && effortsOf(value).includes(row.effort) ? row.effort : undefined }))} />
    <Pick
      label="Effort"
      value={effort}
      options={[follow, ...levels.map(value => ({ value, label: effortLabel(value) }))]}
      disabled={!levels.length}
      hint={harness && !harnessFacts[harness].efforts.length
        ? `${harnessLabel(harness)} 没有单独的 Effort，强弱在模型名里选。`
        : model
          ? !effort && '选择模型后，由 Harness 自动决定。'
          : harness && !levels.length && '先选定模型，才能选 Effort。'}
      onChange={value => onChange(row => ({ ...row, effort: value || undefined }))}
    />
  </div>;
}

export function Setting({ title, busy, children }: { title: string; busy?: boolean; children: ReactNode }) {
  return <section aria-label={title} inert={busy}><h3>{title}</h3>{children}</section>;
}

export function Pick({ label, value = '', options, placeholder, hint, disabled, onChange }: {
  label: string; value?: string; placeholder?: string; options: SettingsChoice[]; hint?: ReactNode; disabled?: boolean; onChange: (value: string) => Promise<void>;
}) {
  return <Field label={label}>
    <InlineSelect layout="bare" label={label} value={value} options={options} placeholder={placeholder} disabled={disabled} onChange={onChange} />
    {hint && <small className="desktop-field-hint">{hint}</small>}
  </Field>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="desktop-field"><span className="desktop-field-label" aria-hidden="true">{label}</span>{children}</div>;
}

export function DutySwitch(props: { checked: boolean; onChange: (onDuty: boolean) => Promise<void> }) {
  return <InlineSwitch {...props} className="agents-share" label="长期值守" description="每个工作空间固定一个会话，常驻左侧；过长时自动切换新会话继续。" />;
}

export function CallSwitch(props: { checked: boolean; onChange: (callable: boolean) => Promise<void> }) {
  return <InlineSwitch {...props} className="agents-share" label="允许会话调用" description="其他会话根据它的说明，遇到合适的任务时无需确认即可派发给它，完成后交回结论。" />;
}

export function ShareSwitch(props: { checked: boolean; onChange: (shared: boolean) => Promise<void> }) {
  return <InlineSwitch {...props} className="agents-share" label="公开给队友" description="使用它创建的会话，队友可以找到、发信并查看状态。发信人可看到处理该信时的最新一句话，其他对话不可见。" />;
}
