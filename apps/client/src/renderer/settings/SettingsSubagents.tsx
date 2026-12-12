import { useEffect, useState } from 'react';
import { harnessLabel } from '../../../../../packages/contract/src/index.ts';
import type { Harness } from '../../../../../packages/contract/src/index.ts';
import { effortLabel } from '../../../../../packages/contract/src/index.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import { InlineField, InlineSelect, InlineSwitch } from './inline.tsx';
import { SubagentTypesSection, TypeRefusal, readSubagentTypes } from './SettingsSubagentTypes.tsx';
import type { SubagentTypes } from './SettingsSubagentTypes.tsx';
import { installationState } from './SettingsModels.tsx';
import type { SettingsChoice, SettingsViewProps } from './types.ts';
import { usePhone } from '../mobile-shell.ts';
import { Empty, Help, LearnMore, ReadState, Section } from './ui.tsx';
import { object } from '../../../../../packages/contract/src/index.ts';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › Harness › Pi / Claude Code › 子代理 (owner 12-06, polyforge#314: a tab of each Harness, no page of its own): the
 * owner's subagent settings of that harness and the types it can use, read from and saved to the host's
 * /api/settings/subagents (workstation/service/subagent-settings.ts; the shapes are its answers as the page reads them,
 * kept in step by client/test/settings-subagents.spec.ts and the service's subagent-settings.test.ts).
 *
 * GET → { issue?, harnesses: { pi?: PiSubagents, claude?: … } }; POST { harness, field, value: string } → the same
 * snapshot plus `saved`. A host from before dev.26 answers 404: the page says it has none.
 *
 * Pi: 启用子代理 (enabled), 子代理数量 (limit), 子代理模型 (model: 'parent' or 'default', the host default chain, with
 * what it resolves to).
 * 可用类型 (SA3, SettingsSubagentTypes.tsx): `types` in the same snapshot; a custom type is one file both harnesses share,
 * each tab lists those its harness can use, and only a desktop edits them.
 * Claude Code (claude-subagent-settings.ts, CSA handoff §4): 启用子代理, 子代理数量 (empty: Claude's own 20), 子代理模型 ('native',
 * 'parent' or 'default'; the last two are strict: Claude ignores the call's and the definition's model). A Claude subagent
 * never starts subagents (the host always passes CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1).
 */

type Effective =
  | { kind: 'parent' }
  | { kind: 'chain'; model: string; label: string; thinking?: string }
  | { kind: 'fallback'; reason: string };
type PiSubagents = {
  enabled: boolean;
  limit: { value: number; min: number; max: number; default: number };
  model: { value: string; options: SettingsChoice[]; effective: Effective; chainIssue?: string };
};
type ClaudeEffective =
  | { kind: 'native' } | { kind: 'parent' }
  | { kind: 'chain'; model: string; label: string; effort?: string }
  | { kind: 'fallback'; reason: string };
type ClaudeSubagents = {
  enabled: boolean;
  limit: { value: number | null; min: number; max: number; native: number };
  model: { value: string; options: SettingsChoice[]; effective: ClaudeEffective; chainIssue?: string };
};
export type SubagentSnapshot = { issue?: string; harnesses: { pi?: PiSubagents; claude?: ClaudeSubagents }; types?: SubagentTypes };
type Field = 'enabled' | 'limit' | 'model';

const path = '/api/settings/subagents';
const typesPath = '/api/settings/subagents/types';
class NotSupported extends Error {}

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const integer = (value: unknown): value is number => Number.isSafeInteger(value);

function readEffective(value: unknown): Effective | undefined {
  const row = object(value);
  if (row?.kind === 'parent') return { kind: 'parent' };
  if (row?.kind === 'chain' && text(row.model) && text(row.label)) {
    return { kind: 'chain', model: row.model, label: row.label, ...(text(row.thinking) ? { thinking: row.thinking } : {}) };
  }
  if (row?.kind === 'fallback' && text(row.reason)) return { kind: 'fallback', reason: row.reason };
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
      ...(text(model.chainIssue) ? { chainIssue: model.chainIssue } : {}) },
  };
}

function readClaudeEffective(value: unknown): ClaudeEffective | undefined {
  const row = object(value);
  if (row?.kind === 'native' || row?.kind === 'parent') return { kind: row.kind };
  if (row?.kind === 'chain' && text(row.model) && text(row.label)) {
    return { kind: 'chain', model: row.model, label: row.label, ...(text(row.effort) ? { effort: row.effort } : {}) };
  }
  if (row?.kind === 'fallback' && text(row.reason)) return { kind: 'fallback', reason: row.reason };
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
      ...(text(model.chainIssue) ? { chainIssue: model.chainIssue } : {}) },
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
  try {
    return await hostJson(to, { method, body, signal });
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    if (error.status === 404 && method === 'GET') throw new NotSupported();
    // A custom type that does not validate: the message for each field (SettingsSubagentTypes.tsx).
    const fields = object(error.body.fields);
    throw fields ? new TypeRefusal(error.message, fields as Record<string, string>) : error;
  }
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

/**
 * A Harness's 子代理 tab (owner 12-06): one read of the host's subagent settings each time it shows, then this harness's
 * 启用、数量、模型 (section 'subagents') and the types it can use (section 'types'; a phone lists them and says to edit
 * them on a computer). A host from before dev.26 has none: the tab says so. Not installed, the harness's section says
 * so. `onOpenDefaultChain`: Harness › 默认值 › 主机默认回退链 (「去主机默认回退链 ›」 under a 子代理模型 on it).
 */
export function HarnessSubagents({ props, harness, active, onOpenDefaultChain }: {
  props: SettingsViewProps; harness: Harness; active: boolean; onOpenDefaultChain?: () => void;
}) {
  const phone = usePhone();
  const disabled = !props.workstation?.connected;
  const [load, setLoad] = useState<{ snapshot?: SubagentSnapshot; error?: string; unsupported?: boolean }>();
  // Counts 「重试」 after a failed read.
  const [revision, setRevision] = useState(0);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => setRevision(value => value + 1));
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    call('GET', undefined, controller.signal).then(data => setLoad({ snapshot: readSubagentSnapshot(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => error instanceof NotSupported ? { unsupported: true }
        : { snapshot: previous?.snapshot, error: error instanceof Error ? error.message : '无法读取子代理设置。' });
    });
    return () => controller.abort();
  }, [active, revision, lost]);
  const snapshot = load?.snapshot;
  // Read only: disconnected, or the host says why (an outdated app or image), once atop the tab.
  const readOnly = disabled || Boolean(snapshot?.issue);
  const { state } = installationState(props.harnessSetup, harness);
  const label = harnessLabel(harness);
  const blocked = !state && props.harnessSetup?.loading ? '正在检查安装状态…'
    : state && state !== 'ready' ? `安装 ${label} 后可设置子代理` : undefined;
  const save = readOnly ? undefined : async (field: Field, value: string) => {
    setLoad({ snapshot: await saveSubagentSetting(harness, field, value) });
  };
  const saveType = readOnly || phone ? undefined : async (input: Record<string, unknown>) => {
    setLoad({ snapshot: await saveSubagentType(input) });
  };
  const pi = snapshot?.harnesses.pi;
  const claude = snapshot?.harnesses.claude;
  const values = harness === 'pi' ? pi : claude;
  return <>
    <Section id="subagents" title="子代理" scope="host" className="pf-settings-subagents">
      {!load ? <ReadState loading what="子代理设置" />
        : load.unsupported ? <Empty>此主机版本没有子代理设置，请先升级主机。</Empty> : <>
          <ReadState error={load.error && '无法读取子代理设置。'} detail={load.error} onRetry={() => setRevision(value => value + 1)} />
          {snapshot?.issue && <p className="pf-settings-muted" role="note">{snapshot.issue}</p>}
          {snapshot && (blocked ? <Empty>{blocked}</Empty>
            : !values ? <Empty>此主机版本没有 {label} 的子代理设置，请先升级主机。</Empty>
            : harness === 'pi' ? <PiSubagentsSection values={pi!} save={save} onOpenDefaultChain={onOpenDefaultChain} />
            : <ClaudeSubagentsSection values={claude!} save={save} onOpenDefaultChain={onOpenDefaultChain} />)}
        </>}
    </Section>
    {snapshot?.types && !blocked && <Section id="types" title="可用类型" scope="host">
      <SubagentTypesSection types={snapshot.types} harness={harness} save={saveType} />
      {phone && <Help>在电脑上编辑自定义类型。</Help>}
    </Section>}
  </>;
}

/** 「去主机默认回退链 ›」 under a 子代理模型 on the host default chain: where its models are set. */
function ChainLink({ kind, onOpenDefaultChain }: { kind: string; onOpenDefaultChain?: () => void }) {
  return onOpenDefaultChain && (kind === 'chain' || kind === 'fallback')
    ? <p className="pf-settings-jumps"><button type="button" className="pf-settings-jump" onClick={onOpenDefaultChain}>去主机默认回退链 ›</button></p>
    : null;
}

function modelDescription({ effective, chainIssue }: PiSubagents['model']): string {
  const issue = chainIssue ? ` ${chainIssue}` : '';
  if (effective.kind === 'parent') return `子代理用父会话当前的模型和思考档位。${issue}`;
  if (effective.kind === 'fallback') return `${effective.reason}${issue}`;
  const thinking = effective.thinking ? `，思考 ${effortLabel(effective.thinking)}` : '';
  return `实际：${effective.label}${thinking}（主机默认回退链首个可用 Pi 模型）。`;
}

function PiSubagentsSection({ values, save, onOpenDefaultChain }: {
  values: PiSubagents; save?: (field: Field, value: string) => Promise<void>; onOpenDefaultChain?: () => void;
}) {
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, default: fallback } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  return <>
    <InlineSwitch label="启用子代理" checked={values.enabled} description="关闭后新会话没有 Agent 工具，运行中的会话不再派新子代理。"
      onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    <InlineField label="子代理数量" value={String(limit)} inputMode="numeric" maxLength={3}
      description={`每个会话同时运行的上限，${min}–${max}，默认 ${fallback}；每个约 110 MB。`}
      validate={next => /^\d+$/.test(next) && Number(next) >= min && Number(next) <= max ? undefined : `子代理数量须为 ${min}–${max} 之间的整数。`}
      onSave={saveLimit && (async next => {
        if (Number(next) === limit) return;
        await saveLimit(String(Number(next)));
      })} />
    <InlineSelect label="子代理模型" value={values.model.value} options={values.model.options}
      description={<span data-effective={values.model.effective.kind}>{modelDescription(values.model)}</span>}
      onChange={saveModel} />
    <ChainLink kind={values.model.effective.kind} onOpenDefaultChain={onOpenDefaultChain} />
  </>;
}

function claudeModelDescription({ effective, chainIssue }: ClaudeSubagents['model']): string {
  const issue = chainIssue ? ` ${chainIssue}` : '';
  if (effective.kind === 'native') return `按 Claude 规则：调用指定 > 类型定义 > 父会话。${issue}`;
  if (effective.kind === 'parent') return `所有子代理用父会话的模型，忽略调用和类型里的指定。${issue}`;
  if (effective.kind === 'fallback') return `${effective.reason}${issue}`;
  const effort = effective.effort ? `，思考档位 ${effortLabel(effective.effort)}` : '';
  return `实际：${effective.label}${effort}；忽略调用和类型里的指定。`;
}

function ClaudeSubagentsSection({ values, save, onOpenDefaultChain }: {
  values: ClaudeSubagents; save?: (field: Field, value: string) => Promise<void>; onOpenDefaultChain?: () => void;
}) {
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, native } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  const refusal = `子代理数量须为 ${min}–${max} 之间的整数，或留空沿用 Claude 默认值。`;
  return <>
    <InlineSwitch label="启用子代理" checked={values.enabled} description="关闭后新会话不能派子代理；运行中的会话重开后生效。"
      onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    {!values.enabled && <p className="pf-settings-muted" role="note">子代理已关闭；数量和模型在重新启用后生效。</p>}
    <InlineField label="子代理数量" value={limit === null ? '' : String(limit)} inputMode="numeric" maxLength={3} placeholder={`默认（${native}）`}
      description={`每个会话同时运行的上限，${min}–${max}；留空用默认 ${native}。`}
      validate={next => next.trim() === '' || (/^\d+$/.test(next.trim()) && Number(next) >= min && Number(next) <= max) ? undefined : refusal}
      onSave={saveLimit && (async next => {
        const value = next.trim() === '' ? '' : String(Number(next));
        if (value === (limit === null ? '' : String(limit))) return;
        await saveLimit(value);
      })} />
    <InlineSelect label="子代理模型" value={values.model.value} options={values.model.options}
      description={<span data-effective={values.model.effective.kind}>{claudeModelDescription(values.model)}</span>}
      onChange={saveModel} />
    <ChainLink kind={values.model.effective.kind} onOpenDefaultChain={onOpenDefaultChain} />
    <LearnMore>子代理不能再派子代理。超出数量上限时，Claude 拒绝新的子代理；改动对之后启动的会话生效。</LearnMore>
  </>;
}
