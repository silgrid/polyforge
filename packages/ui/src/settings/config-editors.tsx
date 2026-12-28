import { useRef } from 'react';
import type { HostConfig, HubSection, Patch, Snapshot, Version } from '@polyforge/settings/model';
import { InlineField } from '../kit/settings/inline.tsx';
import { SettingRow } from '../kit/settings/layout.tsx';

export type Edit<T> = (patch: Patch<T>, version: Version) => Promise<unknown>;

const lines = (value: string) => value.split('\n').map(s => s.trim()).filter(Boolean);
const text = (value: object) => JSON.stringify(Object.entries(value).filter(([, item]) => item !== null).sort());

/** The fields' key: a save of theirs keeps them, so the focus and the ✓ stay; a change from elsewhere starts them afresh, dropping a draft typed over the old values. */
function useFieldsKey({ value, cas }: Snapshot<object | undefined>) {
  const shown = useRef({ key: cas, cas, saved: '' });
  if (shown.current.cas !== cas) shown.current = { key: value && text(value) === shown.current.saved ? shown.current.key : cas, cas, saved: '' };
  return { key: shown.current.key, saving: (patch: object) => { shown.current.saved = text({ ...value, ...patch }); } };
}

const hostFields = {
  socket: ['套接字', 'text'], max_jobs: ['工单并发上限', 'number'], max_tasks: ['任务并发上限', 'number'],
  heavy_slots: ['重任务名额', 'number'],
  default_models: ['默认模型', 'list'], step_timeout: ['步骤超时', 'text'], stall_window: ['卡住判定窗口', 'text'],
  command_path: ['命令路径', 'list'], claude_bin: ['Claude 命令', 'text'], agent_language: ['代理语言', 'text'],
  harness_root: ['执行环境根目录', 'text'], operator_agent_dir: ['操作者代理目录', 'text'],
  transient_error_patterns: ['瞬时错误模式', 'list'], model_error_patterns: ['模型错误模式', 'list'],
  slow_model_median: ['慢模型中位数', 'text'], slow_model_p90: ['慢模型 P90', 'text'],
  container_engine: ['容器引擎', 'text'],
} satisfies { [K in keyof HostConfig]-?: [string, HostConfig[K] extends number | undefined ? 'number' :
  HostConfig[K] extends string[] | undefined ? 'list' : 'text'] };

const capacityKeys = ['max_jobs', 'max_tasks', 'heavy_slots', 'default_models', 'step_timeout', 'stall_window'];

export const hostAdvancedChanged = (value: HostConfig) =>
  (Object.keys(hostFields) as (keyof HostConfig)[]).filter(key => !capacityKeys.includes(key) && value[key] !== undefined).length;

export function HostEditor({ snapshot, update, extraOnly }: {
  snapshot: Snapshot<HostConfig>; update?: Edit<HostConfig>; extraOnly?: boolean;
}) {
  const { key, saving } = useFieldsKey(snapshot);
  return <section key={key} aria-label="主机配置">
    {(Object.keys(hostFields) as (keyof HostConfig)[]).map(name => {
      if (extraOnly && capacityKeys.includes(name)) return null;
      const [label, kind] = hostFields[name];
      const value = snapshot.value[name];
      return <SettingRow key={name} label={label}>
        <InlineField label={label} layout="bare" multiline={kind === 'list'} inputMode={kind === 'number' ? 'numeric' : undefined}
          placeholder={kind === 'list' ? '每行一项' : '默认'} value={Array.isArray(value) ? value.join('\n') : String(value ?? '')}
          onSave={update && (async s => {
            const patch = { [name]: !s.trim() ? null : kind === 'number' ? Number(s) : kind === 'list' ? lines(s) : s.trim() };
            saving(patch);
            await update(patch, { cas: snapshot.cas });
          })} />
      </SettingRow>;
    })}
  </section>;
}

export function HubEditor({ snapshot, update }: {
  snapshot: Snapshot<HubSection | undefined>;
  update?: Edit<Pick<HubSection, 'heartbeat_every'>>;
}) {
  const { value, cas } = snapshot;
  const { key, saving } = useFieldsKey(snapshot);
  if (!value) return null;
  return <section key={key} aria-label="AIHub 配置">
    <SettingRow label="心跳间隔">
      <InlineField label="心跳间隔" layout="bare" value={value.heartbeat_every ?? ''}
        onSave={update && (async s => {
          const patch = { heartbeat_every: s.trim() || null };
          saving(patch);
          await update(patch, { cas });
        })} />
    </SettingRow>
  </section>;
}
