import { useEffect, useState } from 'react';
import { harnessFacts, harnessLabel } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { effortLabel } from '@polyforge/contract';
import { connectionLost, HostError, hostJson } from '../../kit/host-login.ts';
import { InlineField, InlineSelect, InlineSwitch } from '../../kit/settings/inline.tsx';
import { SubagentTypesSection, TypeRefusal, readSubagentTypes } from './SettingsSubagentTypes.tsx';
import type { SubagentTypes } from './SettingsSubagentTypes.tsx';
import { installationState } from './SettingsModels.tsx';
import type { SettingsChoice } from '../../kit/settings/inline.tsx';
import type { SettingsViewProps } from '../../kit/settings/types.ts';
import { usePhone } from '../../kit/mobile-shell.ts';
import { Empty, ReadState } from '../../kit/settings/ui.tsx';
import { SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import { object } from '@polyforge/contract';
import { useReadAgain } from '../../kit/after-outage.ts';

/*
 * 设置 › Harness › Pi / Claude Code › 子代理 (a tab of each Harness, no page of its own): the
 * owner's subagent settings of that harness and the types it can use, read from and saved to the host's
 * /api/settings/subagents (station/src/subagent-settings.ts; the shapes are its answers as the page reads them,
 * kept in step by desktop/test/settings-subagents.spec.ts and the service's subagent-settings.test.ts).
 *
 * GET → { issue?, harnesses: { pi?: PiSubagents, claude?: … } }; POST { harness, field, value: string } → the same
 * snapshot plus `saved`. A host without the service answers 404: the page says it has none.
 *
 * Pi: 启用子代理 (enabled), 子代理数量 (limit), 子代理模型 (model: 'parent' or 'default', the host default chain, with
 * what it resolves to).
 * 可用类型 (SA3, SettingsSubagentTypes.tsx): `types` in the same snapshot; a custom type is one file both harnesses share,
 * each tab lists those its harness can use, and only a desktop edits them.
 * Claude Code (claude-subagent-settings.ts): 启用子代理, 子代理数量 (empty: Claude's own 20), 子代理模型 ('native',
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

export function readSubagentSnapshot(value: unknown): SubagentSnapshot {
  const row = object(value);
  const types = readSubagentTypes(row?.types);
  return { ...(row as SubagentSnapshot), ...(types ? { types } : {}) };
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
 * A Harness's 子代理 tab: one read of the host's subagent settings each time it shows, then this harness's
 * 启用、数量、模型 (section 'subagents') and the types it can use (section 'types'; a phone lists them and says to edit
 * them on a computer). A host that answers 404 has none: the tab says so. Not installed, the harness's section says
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
    <SettingsSection id="subagents" title="子代理" className="pf-settings-subagents pf-set-untitled">
      {!load ? <SettingBlock><ReadState loading what="子代理设置" /></SettingBlock>
        : load.unsupported ? <SettingBlock><Empty>此主机版本没有子代理设置，请先升级主机。</Empty></SettingBlock> : <>
          {load.error && <SettingBlock>
            <ReadState error="无法读取子代理设置。" detail={load.error} onRetry={() => setRevision(value => value + 1)} />
          </SettingBlock>}
          {snapshot?.issue && <SettingBlock><p className="pf-settings-muted" role="note">{snapshot.issue}</p></SettingBlock>}
          {snapshot && (blocked ? <SettingBlock><Empty>{blocked}</Empty></SettingBlock>
            : !values ? <SettingBlock><Empty>此主机版本没有 {label} 的子代理设置，请先升级主机。</Empty></SettingBlock>
            : harness === 'pi' ? <PiSubagentsSection values={pi!} save={save} onOpenDefaultChain={onOpenDefaultChain} />
            : <ClaudeSubagentsSection values={claude!} save={save} onOpenDefaultChain={onOpenDefaultChain} />)}
        </>}
    </SettingsSection>
    {snapshot?.types && !blocked && <SettingsSection id="types" title="可用类型"
      help={phone ? `两个 Harness 共用这些类型，对新启动的子代理生效。模型调用 Agent 时用 subagent_type 选类型。每个类型是一个 .md 文件，也可以直接编辑；文件位置：${snapshot.types.dir}`
        : `两个 Harness 共用，文件在 ${snapshot.types.dir}`}>
      <SubagentTypesSection types={snapshot.types} harness={harnessFacts[harness].features.subagents && harness === 'pi' ? 'pi' : 'claude'} save={saveType} />
      {phone && <SettingBlock><p className="pf-settings-muted" role="note">在电脑上编辑自定义类型。</p></SettingBlock>}
    </SettingsSection>}
  </>;
}

/** 「去主机默认回退链 ›」 under a 子代理模型 on the host default chain: where its models are set. */
const chainLink = (kind: string, onOpen?: () => void) => onOpen && (kind === 'chain' || kind === 'fallback')
  && <button type="button" className="pf-set-link" onClick={onOpen}>去主机默认回退链 ›</button>;

const useNames = () => usePhone() ? { phone: true, enabled: '启用子代理', limit: '子代理数量', model: '子代理模型' }
  : { phone: false, enabled: '启用', limit: '同时跑几个', model: '模型' };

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
  const names = useNames();
  const link = chainLink(values.model.effective.kind, onOpenDefaultChain);
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, default: fallback } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  return <>
    <SettingRow label={names.enabled} help={names.phone && '关闭后新会话没有 Agent 工具，运行中的会话不再派新子代理。'}>
      <InlineSwitch layout="bare" label={names.enabled} checked={values.enabled}
        onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    </SettingRow>
    <SettingRow label={names.limit} help={names.phone && `每个会话同时运行的上限，${min}–${max}，默认 ${fallback}；每个约 110 MB。`}>
      <InlineField layout="bare" label={names.limit} value={String(limit)} inputMode="numeric" maxLength={3}
        validate={next => /^\d+$/.test(next) && Number(next) >= min && Number(next) <= max ? undefined : `子代理数量须为 ${min}–${max} 之间的整数。`}
        onSave={saveLimit && (async next => {
          if (Number(next) === limit) return;
          await saveLimit(String(Number(next)));
        })} />
    </SettingRow>
    <SettingRow label={names.model}>
      <InlineSelect layout="bare" label={names.model} value={values.model.value} options={values.model.options} onChange={saveModel} />
      {(names.phone || values.model.effective.kind !== 'parent' || values.model.chainIssue) && <span className="pf-set-value" data-effective={values.model.effective.kind}>{modelDescription(values.model)}</span>}
      {!names.phone && link}
    </SettingRow>
    {names.phone && link && <SettingBlock>{link}</SettingBlock>}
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
  const names = useNames();
  const link = chainLink(values.model.effective.kind, onOpenDefaultChain);
  const saved = (field: Field) => save && ((value: string) => save(field, value));
  const { value: limit, min, max, native } = values.limit;
  const saveLimit = saved('limit');
  const saveEnabled = saved('enabled');
  const saveModel = saved('model');
  const refusal = `子代理数量须为 ${min}–${max} 之间的整数，或留空沿用 Claude 默认值。`;
  return <>
    <SettingRow label={names.enabled} help={names.phone && '关闭后新会话不能派子代理；运行中的会话重开后生效。'}>
      <InlineSwitch layout="bare" label={names.enabled} checked={values.enabled}
        onChange={saveEnabled && (checked => saveEnabled(String(checked)))} />
    </SettingRow>
    <SettingRow label={names.limit}
      help={names.phone && `每个会话同时运行的上限，${min}–${max}；留空用默认 ${native}。子代理不能再派子代理。超出数量上限时，Claude 拒绝新的子代理；改动对之后启动的会话生效。`}>
      <InlineField layout="bare" label={names.limit} value={limit === null ? '' : String(limit)} inputMode="numeric" maxLength={3} placeholder={names.phone ? `默认（${native}）` : `默认 ${native}`}
        validate={next => next.trim() === '' || (/^\d+$/.test(next.trim()) && Number(next) >= min && Number(next) <= max) ? undefined : refusal}
        onSave={saveLimit && (async next => {
          const value = next.trim() === '' ? '' : String(Number(next));
          if (value === (limit === null ? '' : String(limit))) return;
          await saveLimit(value);
        })} />
    </SettingRow>
    <SettingRow label={names.model}>
      <InlineSelect layout="bare" label={names.model} value={values.model.value} options={values.model.options} onChange={saveModel} />
      {(names.phone || values.model.effective.kind !== 'native' || values.model.chainIssue) && <span className="pf-set-value" data-effective={values.model.effective.kind}>{claudeModelDescription(values.model)}</span>}
      {!names.phone && link}
    </SettingRow>
    {names.phone && link && <SettingBlock>{link}</SettingBlock>}
  </>;
}
