import type { DashboardLive, DashboardMachine, DashboardMachines } from '@polyforge/contract';
import { HostError, readDashboard, usePolledRead } from '@polyforge/ui/kit/browser';
import {
  Button, ConfirmActionDialog, Empty, GapNote, Loading, ReadError, SettingBlock, SettingsCard, SettingsSection, useConfirmAction,
} from '@polyforge/ui/kit/components';
import { byModel, heartbeatText, poolsSummary, slotsText } from './pools-model.ts';
import { removeMachine } from './users-client.ts';
import './settings-pools.css';

const roles: Readonly<Record<string, string>> = { interactive: '收消息', runner: 'runner' };
const drains: Readonly<Record<string, string>> = { upgrade: '已暂停接活', connection: '正在换 AIHub 地址，暂不领新工单' };
const machineColumns = ['机器', '操作者', '角色', '启动方式', '版本', '心跳', '槽位', '状态', '正在执行'] as const;

const readMachines = async (path: string, signal: AbortSignal) => await readDashboard(path, signal) as DashboardMachines;
const readLive = async (path: string, signal: AbortSignal) => await readDashboard(path, signal) as DashboardLive;

function machineState(machine: DashboardMachine) {
  if (machine.stale) return <span className="pf-pools-bad">失联</span>;
  if (machine.live?.drain) return <span className="pf-pools-warn">{drains[machine.live.drain] ?? machine.live.drain}</span>;
  return machine.live ? '正常' : '—';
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
            <td data-label="角色">{machine.role ? roles[machine.role] ?? machine.role : '—'}</td>
            <td data-label="启动方式">{machine.launcher ?? '—'}</td>
            <td data-label="版本"><code>{machine.version ?? '—'}</code></td>
            <td data-label="心跳"><span className={machine.stale ? 'pf-pools-bad' : undefined}>{heartbeatText(machine)}</span></td>
            <td data-label="槽位">{slotsText(machine)}</td>
            <td data-label="状态">{machineState(machine)}</td>
            <td data-label="正在执行">{machine.items.length ? `${machine.items.length} 张` : '—'}</td>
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
      points={['从执行池的列表和失联计数里去掉。', '它跑过的工单和历史都留着。', '它再上线，会自己回到列表。']}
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
            <th scope="col">正在执行</th>
          </tr>
        </thead>
        <tbody>
          {answer.holders.map(holder => <tr key={holder.machine}>
            <th scope="row" data-label="机器">{holder.machine}</th>
            <td data-label="正在执行">{holder.items.length} 张 <small>{holder.items.join('、')}</small></td>
          </tr>)}
        </tbody>
      </table> : <SettingBlock><Empty>目前没有机器在执行你可见的工单。</Empty></SettingBlock>}
    </SettingsCard>
    {answer.capped && <p className="pf-pools-foot">运行中、暂停各只读了前 200 张，可能还有别的机器。</p>}
  </>;
}

function ModelsCard({ read }: { read: ReturnType<typeof usePolledRead<DashboardLive>> }) {
  const answer = read.value;
  if (!answer) {
    return <SettingsSection title="现在在跑">
      <SettingBlock>
        {read.error ? <ReadError error={read.error} retry={read.refresh} what="无法读取实时数据" /> : <Loading what="实时数据" />}
      </SettingBlock>
    </SettingsSection>;
  }
  if (answer.issue) {
    return <SettingsSection title="现在在跑">
      <SettingBlock>
        <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={read.refresh} />
      </SettingBlock>
    </SettingsSection>;
  }
  const rows = byModel(answer.jobs);
  return <SettingsSection title="现在在跑">
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    {rows.length ? <div className="pf-pools-table-card">
      <table className="pf-pools-table" aria-label="现在在跑">
        <thead>
          <tr>
            <th scope="col">harness · 模型</th>
            <th scope="col">在跑</th>
            <th scope="col">限流中</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => <tr key={row.model}>
            <th scope="row" data-label="harness · 模型">{row.model}</th>
            <td data-label="在跑">{row.running}</td>
            <td data-label="限流中"><span className={row.throttled ? 'pf-pools-bad' : undefined}>{row.throttled}</span></td>
          </tr>)}
        </tbody>
      </table>
    </div> : <SettingBlock><Empty>没有向此 AIHub 上报的机器在执行你可见的工单。</Empty></SettingBlock>}
    <p className="pf-pools-foot pf-pools-card-foot">来自各机器的心跳实时摘要，最多每 10 秒更新。</p>
  </SettingsSection>;
}

export function SettingsPools({ profile, revision, onUsers }: { profile: string; revision: number; onUsers?: () => void }) {
  const query = new URLSearchParams({ profile }).toString();
  const machines = usePolledRead(`/api/dashboard/machines?${query}`, readMachines, 30_000, revision);
  const live = usePolledRead(`/api/dashboard/live?${query}`, readLive, 10_000, revision);
  const answer = machines.value;
  const refreshAll = () => {
    machines.refresh();
    live.refresh();
  };
  return <div className="pf-pools" data-settings-section="pools">
    <section className="pf-set-group" aria-label="机器">
      {!answer ? <SettingsCard><SettingBlock>
        {machines.error ? <ReadError error={machines.error} retry={machines.refresh} what="无法读取机器列表" /> : <Loading what="机器列表" />}
      </SettingBlock></SettingsCard>
        : answer.issue ? <SettingsCard><SettingBlock>
          <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={machines.refresh} />
        </SettingBlock></SettingsCard>
        : <>
          <GapNote gap={answer} retry={machines.refresh} />
          {machines.error && <ReadError error={machines.error} retry={machines.refresh} what="刷新失败" />}
          {answer.admin
            ? <AdminMachines profile={profile} answer={answer} onUsers={onUsers} onRemoved={refreshAll} />
            : <MemberMachines answer={answer} />}
        </>}
    </section>
    <ModelsCard read={live} />
  </div>;
}
