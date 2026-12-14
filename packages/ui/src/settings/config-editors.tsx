import { useState } from 'react';
import type { HostConfig, HubSection, Patch, Snapshot, Version } from '@polyforge/settings';
import { Field, lines, number } from '../kit/settings/field.tsx';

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

export function HostEditor({ snapshot, update, extraOnly }: {
  snapshot: Snapshot<HostConfig>; update?: Edit<HostConfig>; extraOnly?: boolean;
}) {
  return <section key={snapshot.cas} aria-label="主机配置">
    {(Object.keys(hostFields) as (keyof HostConfig)[]).map(key => {
      if (extraOnly && ['max_jobs', 'max_tasks', 'heavy_slots', 'heavy_load_threshold', 'default_models', 'step_timeout', 'stall_window'].includes(key)) return null;
      const [label, kind] = hostFields[key];
      const value = snapshot.value[key];
      return <Field key={key} label={label} multiline={kind === 'list'} placeholder={kind === 'list' ? '每行一项' : '默认'}
        value={Array.isArray(value) ? value.join('\n') : String(value ?? '')}
        save={update && (s => update({ [key]: !s.trim() ? null : kind === 'number' ? number(s) :
          kind === 'list' ? lines(s) : s.trim() }, { cas: snapshot.cas }))} />;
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
      <Field label="AIHub 地址" autoFocus value={value.server} save={setServer && (async s => {
        await setServer(s.trim(), { cas });
        setEditing(false);
      })} />
      <button type="button" onClick={() => setEditing(false)}>取消</button>
    </> : <div>AIHub 地址 <code>{value.server}</code>
      <button type="button" disabled={!setServer} onClick={() => setEditing(true)}>修改</button></div>}
    <div>机器 ID <code>{value.machine_id ?? '未知'}</code></div>
    <Field label="AIHub 密钥" secret placeholder="输入新密钥" save={rotateKey && (async s => {
      if (!s || /\s/.test(s)) throw new Error('请输入新的 AIHub 密钥。');
      return rotateKey(s, { cas });
    })} />
    <Field label="并发上限" value={String(value.max_jobs ?? '')} placeholder="沿用主机上限"
      save={update && (s => update({ max_jobs: number(s) }, { cas }))} />
    </>}
    <Field label="心跳间隔" value={value.heartbeat_every}
      save={update && (s => update({ heartbeat_every: s.trim() || null }, { cas }))} />
  </section>;
}
