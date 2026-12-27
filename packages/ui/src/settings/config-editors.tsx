import type { HostConfig, HubSection, Patch, Snapshot, Version } from '@polyforge/settings';
import { InlineField } from '../kit/settings/inline.tsx';
import { SettingRow } from '../kit/settings/layout.tsx';
import { lines, number } from '../kit/settings/field.tsx';

export type Edit<T> = (patch: Patch<T>, version: Version) => Promise<unknown>;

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

/** How many of the advanced host settings have a value in the file (the folded section's summary). */
export const hostAdvancedChanged = (value: HostConfig) =>
  (Object.keys(hostFields) as (keyof HostConfig)[]).filter(key => !capacityKeys.includes(key) && value[key] !== undefined).length;

export function HostEditor({ snapshot, update, extraOnly }: {
  snapshot: Snapshot<HostConfig>; update?: Edit<HostConfig>; extraOnly?: boolean;
}) {
  return <section key={snapshot.cas} aria-label="主机配置">
    {(Object.keys(hostFields) as (keyof HostConfig)[]).map(key => {
      if (extraOnly && capacityKeys.includes(key)) return null;
      const [label, kind] = hostFields[key];
      const value = snapshot.value[key];
      return <SettingRow key={key} label={label}>
        <InlineField label={label} layout="bare" multiline={kind === 'list'} inputMode={kind === 'number' ? 'numeric' : undefined}
          placeholder={kind === 'list' ? '每行一项' : '默认'} value={Array.isArray(value) ? value.join('\n') : String(value ?? '')}
          onSave={update && (async s => { await update({ [key]: !s.trim() ? null : kind === 'number' ? number(s) :
            kind === 'list' ? lines(s) : s.trim() }, { cas: snapshot.cas }); })} />
      </SettingRow>;
    })}
  </section>;
}

export function HubEditor({ snapshot, update }: {
  snapshot: Snapshot<HubSection | undefined>;
  update?: Edit<Pick<HubSection, 'heartbeat_every'>>;
}) {
  const { value, cas } = snapshot;
  if (!value) return null;
  return <section key={cas} aria-label="AIHub 配置">
    <SettingRow label="心跳间隔">
      <InlineField label="心跳间隔" layout="bare" value={value.heartbeat_every ?? ''}
        onSave={update && (async s => { await update({ heartbeat_every: s.trim() || null }, { cas }); })} />
    </SettingRow>
  </section>;
}
