import { useState } from 'react';
import type { HostConfig, HubSection, Patch, Snapshot, Version } from '@polyforge/settings';
import { InlineField, InlineSecret } from '../kit/settings/inline.tsx';
import { SettingRow } from '../kit/settings/layout.tsx';

export type Edit<T> = (patch: Patch<T>, version: Version) => Promise<unknown>;

const hostFields = {
  socket: ['套接字', 'text'], max_jobs: ['工单并发上限', 'number'], max_tasks: ['任务并发上限', 'number'],
  heavy_slots: ['重任务名额', 'number'], heavy_load_threshold: ['重任务负载阈值', 'number'],
  default_models: ['默认模型', 'list'], step_timeout: ['步骤超时', 'text'], stall_window: ['卡住判定窗口', 'text'],
  command_path: ['命令路径', 'list'], claude_bin: ['Claude 命令', 'text'], agent_language: ['代理语言', 'text'],
  harness_root: ['执行环境根目录', 'text'], operator_agent_dir: ['操作者代理目录', 'text'],
  transient_error_patterns: ['瞬时错误模式', 'list'], model_error_patterns: ['模型错误模式', 'list'],
  slow_model_median: ['慢模型中位数', 'text'], slow_model_p90: ['慢模型 P90', 'text'],
  container_engine: ['容器引擎', 'text'],
} satisfies { [K in keyof HostConfig]-?: [string, HostConfig[K] extends number | undefined ? 'number' :
  HostConfig[K] extends string[] | undefined ? 'list' : 'text'] };

const capacityKeys = ['max_jobs', 'max_tasks', 'heavy_slots', 'heavy_load_threshold', 'default_models', 'step_timeout', 'stall_window'];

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
        <InlineField label={label} layout="bare" multiline={kind === 'list'} placeholder={kind === 'list' ? '每行一项' : '默认'}
          value={Array.isArray(value) ? value.join('\n') : String(value ?? '')}
          onSave={update && (async s => { await update({ [key]: !s.trim() ? null : kind === 'number' ? number(s) :
            kind === 'list' ? lines(s) : s.trim() }, { cas: snapshot.cas }); })} />
      </SettingRow>;
    })}
  </section>;
}

export function HubEditor({ snapshot, update, setServer, rotateKey, heartbeatOnly }: {
  heartbeatOnly?: boolean;
  snapshot: Snapshot<HubSection | undefined>;
  update?: Edit<Pick<HubSection, 'max_jobs' | 'heartbeat_every'>>;
  setServer?: (server: string, version: Version) => Promise<unknown>;
  rotateKey?: (key: string, version: Version) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const { value, cas } = snapshot;
  if (!value) return null;
  return <section key={cas} aria-label="AIHub 配置">
    {!heartbeatOnly && <>
    {editing ? <>
      <SettingRow label="AIHub 地址">
        <InlineField label="AIHub 地址" layout="bare" autoFocus value={value.server} onSave={setServer && (async s => {
          await setServer(s.trim(), { cas });
          setEditing(false);
        })} />
        <button type="button" onClick={() => setEditing(false)}>取消</button>
      </SettingRow>
    </> : <SettingRow label="AIHub 地址">
      <code>{value.server}</code>
      <button type="button" disabled={!setServer} onClick={() => setEditing(true)}>修改</button>
    </SettingRow>}
    <SettingRow label="机器 ID"><code>{value.machine_id ?? '未知'}</code></SettingRow>
    <SettingRow label="AIHub 密钥">
      <InlineSecret label="AIHub 密钥" layout="bare" configured={false} placeholder="输入新密钥" trim={false} onSave={rotateKey && (async s => {
        if (!s || /\s/.test(s)) throw new Error('请输入新的 AIHub 密钥。');
        await rotateKey(s, { cas });
      })} />
    </SettingRow>
    <SettingRow label="并发上限">
      <InlineField label="并发上限" layout="bare" value={String(value.max_jobs ?? '')} placeholder="沿用主机上限"
        onSave={update && (async s => { await update({ max_jobs: number(s) }, { cas }); })} />
    </SettingRow>
    </>}
    <SettingRow label="心跳间隔">
      <InlineField label="心跳间隔" layout="bare" value={value.heartbeat_every ?? ''}
        onSave={update && (async s => { await update({ heartbeat_every: s.trim() || null }, { cas }); })} />
    </SettingRow>
  </section>;
}

const lines = (value: string) => value.split('\n').map(s => s.trim()).filter(Boolean);
const number = (value: string) => value.trim() ? Number(value) : null;
