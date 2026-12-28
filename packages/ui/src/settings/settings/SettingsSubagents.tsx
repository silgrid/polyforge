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
import { Dotted, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import { object } from '@polyforge/contract';
import { useReadAgain } from '../../kit/after-outage.ts';

/*
 * The host's /api/settings/subagents (packages/session/src/subagent-settings.ts). GET → { issue?, harnesses: { pi, claude }, types };
 * POST { harness, field, value: string } → the same snapshot plus `saved`. Claude Code's limit is Claude's own 20 when
 * empty; its model 'parent' and 'default' are strict: Claude ignores the call's and the definition's model. A Claude
 * subagent never starts subagents (the host always passes CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1).
 */

type Effective =
  | { kind: 'native' } | { kind: 'parent' }
  | { kind: 'chain'; model: string; label: string; thinking?: string; effort?: string }
  | { kind: 'fallback'; reason: string };
type Subagents = {
  enabled: boolean;
  limit: { value: number | null; min: number; max: number; default?: number; native?: number };
  model: { value: string; options: SettingsChoice[]; effective: Effective; chainIssue?: string };
};
export type SubagentSnapshot = { issue?: string; harnesses: { pi: Subagents; claude: Subagents }; types?: SubagentTypes };
type Field = 'enabled' | 'limit' | 'model';

const path = '/api/settings/subagents';
const typesPath = '/api/settings/subagents/types';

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

/** Saves (`{action:'save', type, previous?}`) or deletes (`{action:'delete', name}`) a custom type. */
export async function saveSubagentType(input: Record<string, unknown>): Promise<SubagentSnapshot> {
  return readSubagentSnapshot(await call('POST', input, undefined, typesPath));
}

/** Reads the settings again each time the tab shows. */
export function HarnessSubagents({ props, harness, active, onOpenDefaultChain }: {
  props: SettingsViewProps; harness: Harness; active: boolean; onOpenDefaultChain?: () => void;
}) {
  const phone = usePhone();
  const disabled = !props.workstation?.connected;
  const [load, setLoad] = useState<{ snapshot?: SubagentSnapshot; error?: string }>();
  const [revision, setRevision] = useState(0);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => setRevision(value => value + 1));
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    call('GET', undefined, controller.signal).then(data => setLoad({ snapshot: readSubagentSnapshot(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => ({ snapshot: previous?.snapshot, error: error instanceof Error ? error.message : '无法读取子代理设置。' }));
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
  return <>
    <SettingsSection id="subagents" title="子代理" className="pf-settings-subagents pf-set-untitled">
      {!load ? <SettingBlock><ReadState loading what="子代理设置" /></SettingBlock>
        : <>
          {load.error && <SettingBlock>
            <ReadState error="无法读取子代理设置。" detail={load.error} onRetry={() => setRevision(value => value + 1)} />
          </SettingBlock>}
          {snapshot?.issue && <SettingBlock><p className="pf-settings-muted" role="note">{snapshot.issue}</p></SettingBlock>}
          {snapshot && (blocked ? <SettingBlock><Empty>{blocked}</Empty></SettingBlock>
            : <SubagentsSection harness={harness === 'pi' ? 'pi' : 'claude'} snapshot={snapshot} save={save} onOpenDefaultChain={onOpenDefaultChain} />)}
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

const chainLink = (kind: string, onOpen?: () => void) => onOpen && (kind === 'chain' || kind === 'fallback')
  && <button type="button" className="pf-set-link" onClick={onOpen}>去主机默认回退链 ›</button>;

const useNames = () => usePhone() ? { phone: true, enabled: '启用子代理', limit: '子代理数量', model: '子代理模型' }
  : { phone: false, enabled: '启用', limit: '同时跑几个', model: '模型' };

const words = {
  pi: {
    enabled: '关闭后新会话没有 Agent 工具，运行中的会话不再派新子代理。',
    limit: ({ min, max, default: own }: Subagents['limit']) => `每个会话同时运行的上限，${min}–${max}，默认 ${own}；每个约 110 MB。`,
    refusal: '。', usual: 'parent', native: '', parent: '子代理用父会话当前的模型和思考档位。',
    effort: '思考', chain: '（主机默认回退链首个可用 Pi 模型）。',
  },
  claude: {
    enabled: '关闭后新会话不能派子代理；运行中的会话重开后生效。',
    limit: ({ min, max, native }: Subagents['limit']) =>
      `每个会话同时运行的上限，${min}–${max}；留空用默认 ${native}。子代理不能再派子代理。超出数量上限时，Claude 拒绝新的子代理；改动对之后启动的会话生效。`,
    refusal: '，或留空沿用 Claude 默认值。', usual: 'native', native: '按 Claude 规则：调用指定 > 类型定义 > 父会话。',
    parent: '所有子代理用父会话的模型，忽略调用和类型里的指定。',
    effort: '思考档位', chain: '；忽略调用和类型里的指定。',
  },
} as const;

function modelDescription({ effective, chainIssue }: Subagents['model'], text: typeof words[keyof typeof words]): string {
  if (effective.kind === 'chain') {
    const effort = effective.thinking ?? effective.effort;
    return `实际：${effective.label}${effort ? `，${text.effort} ${effortLabel(effort)}` : ''}${text.chain}`;
  }
  return `${effective.kind === 'fallback' ? effective.reason : text[effective.kind]}${chainIssue ? ` ${chainIssue}` : ''}`;
}

function SubagentsSection({ harness, snapshot, save, onOpenDefaultChain }: {
  harness: keyof typeof words; snapshot: SubagentSnapshot; save?: (field: Field, value: string) => Promise<void>; onOpenDefaultChain?: () => void;
}) {
  const names = useNames();
  const text = words[harness];
  const { enabled, limit, model } = snapshot.harnesses[harness];
  const link = chainLink(model.effective.kind, onOpenDefaultChain);
  const shown = String(limit.value ?? '');
  return <>
    <SettingRow label={names.enabled} help={names.phone && text.enabled}>
      <InlineSwitch layout="bare" label={names.enabled} checked={enabled} onChange={save && (checked => save('enabled', String(checked)))} />
    </SettingRow>
    <SettingRow label={names.limit} help={names.phone && text.limit(limit)}>
      <InlineField layout="bare" label={names.limit} value={shown} inputMode="numeric" maxLength={3}
        placeholder={limit.native === undefined ? undefined : names.phone ? `默认（${limit.native}）` : `默认 ${limit.native}`}
        validate={next => (limit.native !== undefined && !next.trim()) || (/^\d+$/.test(next.trim()) && Number(next) >= limit.min && Number(next) <= limit.max)
          ? undefined : `子代理数量须为 ${limit.min}–${limit.max} 之间的整数${text.refusal}`}
        onSave={save && (async next => {
          const value = next.trim() && String(Number(next));
          if (value !== shown) await save('limit', value);
        })} />
    </SettingRow>
    <SettingRow label={names.model}>
      <InlineSelect layout="bare" label={names.model} value={model.value} options={model.options} onChange={save && (value => save('model', value))} />
      {(names.phone || model.effective.kind !== text.usual || model.chainIssue) && <span className="pf-set-value" data-effective={model.effective.kind}><Dotted text={modelDescription(model, text)} /></span>}
      {!names.phone && link}
    </SettingRow>
    {names.phone && link && <SettingBlock>{link}</SettingBlock>}
  </>;
}
