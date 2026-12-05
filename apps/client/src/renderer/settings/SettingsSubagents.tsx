import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { harnessLabel } from '../../shared/contract.ts';
import type { Harness } from '../../shared/contract.ts';
import { fetchWithLogin } from '../host-login.ts';
import { ErrorDetail } from '../ui/index.ts';
import { InlineField, InlineSelect, InlineSwitch } from './inline.tsx';
import { SubagentTypesSection, TypeRefusal, readSubagentTypes } from './SettingsSubagentTypes.tsx';
import type { SubagentTypes } from './SettingsSubagentTypes.tsx';
import { harnesses, installationState } from './SettingsModels.tsx';
import type { SettingsChoice, SettingsViewProps } from './types.ts';
import { Empty, PageHead } from './ui.tsx';

/*
 * 设置 › 子代理: the owner's subagent settings, one section per harness, read from and saved to the host's
 * /api/settings/subagents (workstation/service/subagent-settings.ts; the Bundle ships only the service, so the shapes
 * are kept in step by hand and by client/test/settings-subagents.spec.ts and the service's subagent-settings.test.ts).
 *
 * GET → { issue?, harnesses: { pi?: PiSubagents, claude?: … } }; POST { harness, field, value: string } → the same
 * snapshot plus `saved`. A host from before dev.26 answers 404: the block is not shown.
 *
 * Pi: 启用子代理 (enabled), 子代理数量 (limit), 子代理模型 (model: 'parent' or 'tier:<id>', with what it resolves to).
 * 自定义类型 (SA3, SettingsSubagentTypes.tsx): `types` in the same snapshot, shared by both harnesses, shown in the Pi section.
 * Claude Code (claude-subagent-settings.ts, CSA handoff §4): 启用子代理, 子代理数量 (empty: Claude's own 20), 子代理模型 ('native',
 * 'parent' or 'tier:<id>'; the last two are strict: Claude ignores the call's and the definition's model). A Claude subagent
 * never starts subagents (the host always passes CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1).
 */

type Effective =
  | { kind: 'parent' }
  | { kind: 'tier'; tier: string; model: string; label: string; thinking?: string }
  | { kind: 'fallback'; tier: string; reason: string };
type PiSubagents = {
  enabled: boolean;
  limit: { value: number; min: number; max: number; default: number };
  model: { value: string; options: SettingsChoice[]; effective: Effective; tiersIssue?: string };
};
type ClaudeEffective =
  | { kind: 'native' } | { kind: 'parent' }
  | { kind: 'tier'; tier: string; model: string; label: string; effort?: string }
  | { kind: 'fallback'; tier: string; reason: string };
type ClaudeSubagents = {
  enabled: boolean;
  limit: { value: number | null; min: number; max: number; native: number };
  model: { value: string; options: SettingsChoice[]; effective: ClaudeEffective; tiersIssue?: string };
};
export type SubagentSnapshot = { issue?: string; harnesses: { pi?: PiSubagents; claude?: ClaudeSubagents }; types?: SubagentTypes };
type Field = 'enabled' | 'limit' | 'model';

const path = '/api/settings/subagents';
const typesPath = '/api/settings/subagents/types';
const thinkingLabels: Readonly<Record<string, string>> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
};

class NotSupported extends Error {}

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const integer = (value: unknown): value is number => Number.isSafeInteger(value);

function readEffective(value: unknown): Effective | undefined {
  const row = object(value);
  if (row?.kind === 'parent') return { kind: 'parent' };
  if (row?.kind === 'tier' && text(row.tier) && text(row.model) && text(row.label)) {
    return { kind: 'tier', tier: row.tier, model: row.model, label: row.label, ...(text(row.thinking) ? { thinking: row.thinking } : {}) };
  }
  if (row?.kind === 'fallback' && text(row.tier) && text(row.reason)) return { kind: 'fallback', tier: row.tier, reason: row.reason };
}

function readPi(value: unknown): PiSubagents | undefined {
  const row = object(value);
  const limit = object(row?.limit);
  const model = object(row?.model);
  const effective = readEffective(model?.effective);
  const options = Array.isArray(model?.options) ? model.options.map(object) : undefined;
  if (!row || typeof row.enabled !== 'boolean' || !limit || ![limit.value, limit.min, limit.max, limit.default].every(integer) ||
      (limit.min as number) < 1 || (limit.value as number) < (limit.min as number) || (limit.value as number) > (limit.max as number) ||
      !model || !text(model.value) || !effective || !options?.every(option => text(option?.value) && text(option?.label))) return;
  return {
    enabled: row.enabled,
    limit: { value: limit.value as number, min: limit.min as number, max: limit.max as number, default: limit.default as number },
    model: { value: model.value, options: options.map(option => ({ value: option!.value as string, label: option!.label as string })), effective,
      ...(text(model.tiersIssue) ? { tiersIssue: model.tiersIssue } : {}) },
  };
}

function readClaudeEffective(value: unknown): ClaudeEffective | undefined {
  const row = object(value);
  if (row?.kind === 'native' || row?.kind === 'parent') return { kind: row.kind };
  if (row?.kind === 'tier' && text(row.tier) && text(row.model) && text(row.label)) {
    return { kind: 'tier', tier: row.tier, model: row.model, label: row.label, ...(text(row.effort) ? { effort: row.effort } : {}) };
  }
  if (row?.kind === 'fallback' && text(row.tier) && text(row.reason)) return { kind: 'fallback', tier: row.tier, reason: row.reason };
}

function readClaude(value: unknown): ClaudeSubagents | undefined {
  const row = object(value);
  const limit = object(row?.limit);
  const model = object(row?.model);
  const effective = readClaudeEffective(model?.effective);
  const options = Array.isArray(model?.options) ? model.options.map(object) : undefined;
  if (!row || typeof row.enabled !== 'boolean' || !limit || ![limit.min, limit.max, limit.native].every(integer) ||
      (limit.value !== null && (!integer(limit.value) || limit.value < (limit.min as number) || limit.value > (limit.max as number))) ||
      !model || !text(model.value) || !effective || !options?.every(option => text(option?.value) && text(option?.label))) return;
  return {
    enabled: row.enabled,
    limit: { value: limit.value as number | null, min: limit.min as number, max: limit.max as number, native: limit.native as number },
    model: { value: model.value, options: options.map(option => ({ value: option!.value as string, label: option!.label as string })), effective,
      ...(text(model.tiersIssue) ? { tiersIssue: model.tiersIssue } : {}) },
  };
}

export function readSubagentSnapshot(value: unknown): SubagentSnapshot {
  const row = object(value);
  const harnesses = object(row?.harnesses);
  const pi = harnesses?.pi === undefined ? undefined : readPi(harnesses.pi);
  const claude = harnesses?.claude === undefined ? undefined : readClaude(harnesses.claude);
  if (!harnesses || (harnesses.pi !== undefined && !pi) || (harnesses.claude !== undefined && !claude)) throw new Error('主机返回了无效的子代理设置。');
  const types = readSubagentTypes(row?.types);
  return { ...(text(row?.issue) ? { issue: row.issue } : {}), harnesses: { ...(pi ? { pi } : {}), ...(claude ? { claude } : {}) },
    ...(types ? { types } : {}) };
}

async function call(method: 'GET' | 'POST', body?: unknown, signal?: AbortSignal, to = path): Promise<Record<string, unknown>> {
  const response = await fetchWithLogin(to, { method, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (response.status === 404 && method === 'GET') throw new NotSupported();
  const data = object(await response.json().catch(() => undefined));
  const message = text(data?.error) ? data.error : `主机请求失败（HTTP ${response.status}）。`;
  // A custom type that does not validate: the message for each field (SettingsSubagentTypes.tsx).
  if (!response.ok && object(data?.fields)) throw new TypeRefusal(message, object(data!.fields) as Record<string, string>);
  if (!response.ok) throw new Error(message);
  if (!data) throw new Error('主机未返回子代理设置。');
  return data;
}

export async function saveSubagentSetting(harness: Harness, field: Field, value: string): Promise<SubagentSnapshot> {
  const data = await call('POST', { harness, field, value });
  const saved = object(data.saved);
  if (saved?.harness !== harness || saved.field !== field || saved.value !== value) throw new Error('无法确认子代理设置的保存结果。');
  return readSubagentSnapshot(data);
}

/** Saves (`{action:'save', type, previous?}`) or deletes (`{action:'delete', name}`) a custom type; the new snapshot. */
export async function saveSubagentType(input: Record<string, unknown>): Promise<SubagentSnapshot> {
  return readSubagentSnapshot(await call('POST', input, undefined, typesPath));
}

/** 设置 › 子代理 (owner Q7, its own page): a section per Harness; not installed, a section says so. */
export function SettingsSubagentsPage({ props, active }: { props: SettingsViewProps; active: boolean }) {
  const disabled = !props.workstation?.connected;
  return <>
    <PageHead title="子代理" />
    {harnesses.map(harness => {
      const { state } = installationState(props.harnessSetup, harness);
      const blocked = !state && props.harnessSetup?.loading ? '正在检查安装状态…'
        : state && state !== 'ready' ? `安装 ${harnessLabel(harness)} 后可设置子代理` : undefined;
      return <SettingsSubagents key={harness} harness={harness} active={active} disabled={disabled} blocked={blocked} />;
    })}
  </>;
}

/**
 * The 子代理 section of `harness`: read when the page is shown (`active`), nothing for a host that does not know the
 * route. `disabled`: the page is disconnected or the harness is not installed (`blocked` says why).
 */
export function SettingsSubagents({ harness, active, disabled, blocked }: {
  harness: Harness; active: boolean; disabled: boolean; blocked?: string;
}) {
  const [load, setLoad] = useState<{ snapshot?: SubagentSnapshot; error?: string; unsupported?: boolean }>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    call('GET', undefined, controller.signal).then(data => setLoad({ snapshot: readSubagentSnapshot(data) }), error => {
      if (controller.signal.aborted) return;
      setLoad(previous => error instanceof NotSupported ? { unsupported: true }
        : { snapshot: previous?.snapshot, error: error instanceof Error ? error.message : '无法读取子代理设置。' });
    });
    return () => controller.abort();
  }, [active]);
  if (!load || load.unsupported) return null;
  const save = async (field: Field, value: string) => {
    const snapshot = await saveSubagentSetting(harness, field, value);
    setLoad({ snapshot });
  };
  const saveType = async (input: Record<string, unknown>) => {
    const snapshot = await saveSubagentType(input);
    setLoad({ snapshot });
  };
  if (harness !== 'pi') {
    const claude = load.snapshot?.harnesses.claude;
    if (!claude && !load.error) return null;
    const claudeTypes = load.snapshot?.types?.items.filter(item => item.harnesses?.claude).map(item => item.name) ?? [];
    return <SubagentsSection harness={harness}>{blocked ? <Empty>{blocked}</Empty> : <>
      {load.error && <ErrorDetail className="pf-settings-error" detail={load.error}>无法读取子代理设置，返回此页时会重试。</ErrorDetail>}
      {load.snapshot?.issue && <p className="pf-settings-muted" role="note">{load.snapshot.issue}</p>}
      {claude && <ClaudeSubagentsSection values={claude} save={disabled || load.snapshot?.issue ? undefined : save} />}
      {load.snapshot?.types && <p className="pf-settings-muted" data-testid="claude-subagent-types">
        自定义类型与 Pi 共用，在本页「Pi」节中管理；给 Claude Code 用的类型：{claudeTypes.length ? claudeTypes.join('、') : '无'}。
      </p>}
    </>}</SubagentsSection>;
  }
  const pi = load.snapshot?.harnesses.pi;
  if (!pi && !load.error) return null;
  return <SubagentsSection harness={harness}>{blocked ? <Empty>{blocked}</Empty> : <>
    {load.error && <ErrorDetail className="pf-settings-error" detail={load.error}>无法读取子代理设置，返回此页时会重试。</ErrorDetail>}
    {load.snapshot?.issue && <p className="pf-settings-muted" role="note">{load.snapshot.issue}</p>}
    {pi && <PiSubagentsSection values={pi} save={disabled || load.snapshot?.issue ? undefined : save} />}
    {load.snapshot?.types && <SubagentTypesSection types={load.snapshot.types} tierOptions={pi?.model.options ?? []}
      save={disabled || load.snapshot.issue ? undefined : saveType} />}
  </>}</SubagentsSection>;
}

/** A Harness's section of the page, named after it. */
function SubagentsSection({ harness, children }: { harness: Harness; children: ReactNode }) {
  const titleId = useId();
  return <section className="pf-settings-group pf-settings-harness-subagents" aria-labelledby={titleId} data-harness={harness}>
    <div className="pf-settings-section-head"><h3 id={titleId}>{harnessLabel(harness)}</h3></div>
    {children}
  </section>;
}

function modelDescription({ effective, tiersIssue }: PiSubagents['model']): string {
  const issue = tiersIssue ? ` ${tiersIssue}` : '';
  if (effective.kind === 'parent') return `子代理使用父会话当前的模型和思考档位（继续运行的子代理也一样）。${issue}`;
  if (effective.kind === 'fallback') return `${effective.reason}${issue}`;
  const thinking = effective.thinking ? `，思考 ${thinkingLabels[effective.thinking] ?? effective.thinking}` : '';
  return `能力档 ${effective.tier} → ${effective.label}${thinking}。按能力档的第一个 Pi 模型；能力档在「设置 → 能力档」中修改。`;
}

function PiSubagentsSection({ values, save }: { values: PiSubagents; save?: (field: Field, value: string) => Promise<void> }) {
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, default: fallback } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  return <>
    <InlineSwitch label="启用子代理" checked={values.enabled}
      description="关闭后，新开的 Pi 会话不加载子代理扩展（没有 Agent 工具）；已在运行的会话不再启动新的子代理。"
      onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    <InlineField label="子代理数量" value={String(limit)} inputMode="numeric" maxLength={3}
      description={`每个 Pi 会话同时运行的子代理上限（前台、后台、继续运行的都算），${min}–${max}，默认 ${fallback}。` +
        '对之后启动的子代理生效，已在运行的不受影响；每个子代理约占 110 MB 内存。'}
      validate={next => /^\d+$/.test(next) && Number(next) >= min && Number(next) <= max ? undefined : `子代理数量须为 ${min}–${max} 之间的整数。`}
      onSave={saveLimit && (async next => {
        if (Number(next) === limit) return;
        await saveLimit(String(Number(next)));
      })} />
    <InlineSelect label="子代理模型" value={values.model.value} options={values.model.options}
      description={<span data-effective={values.model.effective.kind}>{modelDescription(values.model)}</span>}
      onChange={saveModel} />
  </>;
}

function claudeModelDescription({ effective, tiersIssue }: ClaudeSubagents['model']): string {
  const issue = tiersIssue ? ` ${tiersIssue}` : '';
  if (effective.kind === 'native') return `按 Claude 自己的规则：Agent 调用指定的模型，否则代理定义里的模型，否则跟随父会话。${issue}`;
  if (effective.kind === 'parent') return `所有子代理（含工作流）使用父会话当前的模型，忽略调用和代理定义（含自定义类型）里指定的模型。${issue}`;
  if (effective.kind === 'fallback') return `${effective.reason}${issue}`;
  const effort = effective.effort ? `，Effort ${thinkingLabels[effective.effort] ?? effective.effort}` : '';
  return `能力档 ${effective.tier} → ${effective.label}${effort}。所有子代理使用这个模型，忽略调用和代理定义（含自定义类型）里指定的模型；能力档在「设置 → 能力档」中修改。`;
}

function ClaudeSubagentsSection({ values, save }: { values: ClaudeSubagents; save?: (field: Field, value: string) => Promise<void> }) {
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, native } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  const refusal = `子代理数量须为 ${min}–${max} 之间的整数，或留空沿用 Claude 默认值。`;
  return <>
    <InlineSwitch label="启用子代理" checked={values.enabled}
      description="关闭后，新启动的 Claude Code 会话没有 Agent 和 Workflow 工具，不能派子代理；正在运行的会话要重新打开后才生效。子代理不能再派子代理；项目内授权和只读两档始终没有子代理。"
      onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    {!values.enabled && <p className="pf-settings-muted" role="note">子代理已关闭，以下设置在重新启用后生效。</p>}
    <InlineField label="子代理数量" value={limit === null ? '' : String(limit)} inputMode="numeric" maxLength={3} placeholder={`默认（${native}）`}
      description={`每个 Claude Code 会话同时运行的子代理上限（前台、后台都算），${min}–${max}；留空沿用 Claude 默认值 ${native}。` +
        '超出时 Claude 会拒绝新的子代理。对之后启动的会话生效。'}
      validate={next => next.trim() === '' || (/^\d+$/.test(next.trim()) && Number(next) >= min && Number(next) <= max) ? undefined : refusal}
      onSave={saveLimit && (async next => {
        const value = next.trim() === '' ? '' : String(Number(next));
        if (value === (limit === null ? '' : String(limit))) return;
        await saveLimit(value);
      })} />
    <InlineSelect label="子代理模型" value={values.model.value} options={values.model.options}
      description={<span data-effective={values.model.effective.kind}>{claudeModelDescription(values.model)}</span>}
      onChange={saveModel} />
  </>;
}
