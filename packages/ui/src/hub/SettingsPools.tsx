import type { ReactNode } from 'react';
import type { DashboardGap, DashboardIssue, DashboardLive, DashboardMachine, DashboardMachines } from '@polyforge/contract';
import { HostError, readDashboard, usePolledRead } from '@polyforge/ui/kit/browser';
import {
  Button, ConfirmActionDialog, Empty, GapNote, Loading, ReadError, SettingBlock, SettingsCard, SettingsSection, useConfirmAction,
} from '@polyforge/ui/kit/components';
import { byModel, heartbeatText, poolsSummary, slotsText } from './pools-model.ts';
import { removeMachine } from './users-client.ts';
import './settings-pools.css';

const roles: Readonly<Record<string, string>> = { interactive: '收消息', runner: 'runner' };
const drains: Readonly<Record<string, string>> = { upgrade: '已暂停接活', connection: '正在换 AIHub 地址，暂不领新工单' };
const machineColumns = ['机器', '操作者', '角色', '版本', '心跳', '槽位', '状态', '运行中'] as const;

const readMachines = async (path: string, signal: AbortSignal) => await readDashboard(path, signal) as DashboardMachines;
const readLive = async (path: string, signal: AbortSignal) => await readDashboard(path, signal) as DashboardLive;

function machineState(machine: DashboardMachine) {
  if (machine.stale) return <span className="pf-pools-bad">离线</span>;
  if (machine.live?.drain) return <span className="pf-pools-warn">{drains[machine.live.drain] ?? machine.live.drain}</span>;
  return machine.live ? '正常' : '—';
}

function machineRole(machine: DashboardMachine) {
  const role = machine.role ? roles[machine.role] ?? machine.role : undefined;
  if (!role && !machine.launcher) return '—';
  return <>
    {role ?? machine.launcher}
    {role && machine.launcher && <small>{machine.launcher}</small>}
  </>;
}

function PolledBody<T extends DashboardGap & { issue?: DashboardIssue }>({ read, what, children }: {
  read: ReturnType<typeof usePolledRead<T>>;
  what: string;
  children: (value: T) => ReactNode;
}) {
  const answer = read.value;
  if (!answer) {
    return read.error
      ? <ReadError error={read.error} retry={read.refresh} what={`无法读取${what}`} />
      : <Loading what={what} />;
  }
  if (answer.issue) {
    return <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={read.refresh} />;
  }
  return <>
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    {children(answer)}
  </>;
}

function AdminMachines({ profile, answer, onUsers, onRemoved }: {
  profile: string;
  answer: Extract<DashboardMachines, { admin: true }>;
  onUsers?: () => void;
  onRemoved: () => void;
}) {
  const removal = useConfirmAction<string>();
  return <>
    <p className="pf-pools-summary">{poolsSummary(answer.machines, answer.staleAfter)}</p>
    <SettingsCard className="pf-pools-table-card">
      {answer.machines.length ? <table className="pf-pools-table" aria-label="机器">
        <thead>
          <tr>
            {machineColumns.map(column => <th key={column} scope="col">{column}</th>)}
            <th scope="col" aria-label="操作" />
          </tr>
        </thead>
        <tbody>
          {answer.machines.map(machine => <tr key={machine.id} data-stale={machine.stale || undefined}>
            <th scope="row" data-label="机器">{machine.id}</th>
            <td data-label="操作者">{machine.operator ?? '—'}</td>
            <td data-label="角色">{machineRole(machine)}</td>
            <td data-label="版本"><code>{machine.version ?? '—'}</code></td>
            <td data-label="心跳"><span className={machine.stale ? 'pf-pools-bad' : undefined}>{heartbeatText(machine)}</span></td>
            <td data-label="槽位">{slotsText(machine)}</td>
            <td data-label="状态">{machineState(machine)}</td>
            <td data-label="运行中">{machine.items.length ? `${machine.items.length} 张` : '—'}</td>
            <td className={machine.stale ? 'pf-pools-row-act' : undefined}>
              {machine.stale && <Button size="small" aria-label={`移除 ${machine.id}`} onClick={() => removal.ask(machine.id)}>移除</Button>}
            </td>
          </tr>)}
        </tbody>
      </table> : <SettingBlock><Empty>还没有机器向此 AIHub 报到。</Empty></SettingBlock>}
    </SettingsCard>
    {onUsers && <p className="pf-pools-foot">
      用户与机器用户的密钥在设置里管理 <button type="button" className="pf-set-link" onClick={onUsers}>用户 ›</button>
    </p>}
    <ConfirmActionDialog action={removal} title={`移除 ${removal.subject}？`} confirmLabel="移除" danger={false}
      points={['从执行池的列表和离线计数中移除。', '它执行过的工单和历史都保留。', '它再次上线后会自动回到列表。']}
      onConfirm={async machine => {
        await removeMachine(profile, machine);
        onRemoved();
      }} />
  </>;
}

function MemberMachines({ answer }: { answer: Extract<DashboardMachines, { admin: false }> }) {
  return <>
    <p className="pf-pools-banner">执行池、心跳与槽位仅 AIHub 管理员可见；这里列出正在执行你可见工单的机器。</p>
    <SettingsCard className="pf-pools-table-card">
      {answer.holders.length ? <table className="pf-pools-table" aria-label="机器">
        <thead>
          <tr>
            <th scope="col">机器</th>
            <th scope="col">运行中</th>
          </tr>
        </thead>
        <tbody>
          {answer.holders.map(holder => <tr key={holder.machine}>
            <th scope="row" data-label="机器">{holder.machine}</th>
            <td data-label="运行中">{holder.items.length} 张 <small>{holder.items.join('、')}</small></td>
          </tr>)}
        </tbody>
      </table> : <SettingBlock><Empty>目前没有机器在执行你可见的工单。</Empty></SettingBlock>}
    </SettingsCard>
    {answer.capped && <p className="pf-pools-foot">运行中、暂停各只读了前 200 张，可能还有别的机器。</p>}
  </>;
}

function ModelsCard({ read }: { read: ReturnType<typeof usePolledRead<DashboardLive>> }) {
  return <SettingsSection title="当前运行中" className="pf-pools-models">
    <PolledBody read={read} what="实时数据">
      {answer => {
        const rows = byModel(answer.jobs);
        return <>
          {rows.length ? <div className="pf-pools-table-card">
            <table className="pf-pools-table" aria-label="当前运行中">
              <thead>
                <tr>
                  <th scope="col">harness · 模型</th>
                  <th scope="col">运行中</th>
                  <th scope="col">限流中</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => <tr key={row.model}>
                  <th scope="row" data-label="harness · 模型">{row.model}</th>
                  <td data-label="运行中">{row.running}</td>
                  <td data-label="限流中"><span className={row.throttled ? 'pf-pools-bad' : undefined}>{row.throttled}</span></td>
                </tr>)}
              </tbody>
            </table>
          </div> : <SettingBlock><Empty>没有向此 AIHub 上报的机器在执行你可见的工单。</Empty></SettingBlock>}
          <p className="pf-pools-foot pf-pools-card-foot">来自各机器的心跳实时摘要，最多每 10 秒更新。</p>
        </>;
      }}
    </PolledBody>
  </SettingsSection>;
}

export function SettingsPools({ profile, revision, onUsers }: { profile: string; revision: number; onUsers?: () => void }) {
  const query = new URLSearchParams({ profile }).toString();
  const machines = usePolledRead(`/api/dashboard/machines?${query}`, readMachines, 30_000, revision);
  const live = usePolledRead(`/api/dashboard/live?${query}`, readLive, 10_000, revision);
  return <div className="pf-pools" data-settings-section="pools">
    <section className="pf-set-group pf-pools-machines" aria-label="机器">
      <PolledBody read={machines} what="机器列表">
        {answer => answer.admin
          ? <AdminMachines profile={profile} answer={answer} onUsers={onUsers} onRemoved={machines.refresh} />
          : <MemberMachines answer={answer} />}
      </PolledBody>
    </section>
    <ModelsCard read={live} />
  </div>;
}
