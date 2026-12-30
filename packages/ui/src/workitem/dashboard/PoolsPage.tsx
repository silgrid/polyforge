import type { DashboardMachine, DashboardMachines } from '@polyforge/contract';
import { formatDuration } from '../../kit/format.ts';
import { HostError } from '@polyforge/ui/kit/browser';
import { Button, ConfirmActionDialog, useConfirmAction } from '@polyforge/ui/kit/components';
import { GapNote, Loading, ReadError, SettingsJump } from './parts.tsx';
import { dashboardPaths, readDashboard, refreshMs, removeMachine, usePolledRead } from './reads.ts';

const roles: Readonly<Record<string, string>> = { interactive: '收消息', runner: 'runner' };

const drains: Readonly<Record<string, string>> = { upgrade: '已暂停接活', connection: '正在换 AIHub 地址，暂不领新工单' };

function slotsText({ live }: DashboardMachine) {
  if (!live) return '—';
  const { busy, max, pending } = live.slots;
  return `${busy}/${max}${pending ? ` · 等待 ${pending}` : ''}`;
}

function heartbeat(machine: DashboardMachine) {
  const age = machine.heartbeatAgeSeconds;
  if (machine.stale) return age === undefined ? '失联' : `失联 ${formatDuration(age * 1000, true)}`;
  return age === undefined ? '—' : `${formatDuration(age * 1000, true)}前`;
}

// The host answers its kept list for a while after a removal; a machine that reports again has another heartbeat.
const removalKey = (profile: string, { id, heartbeatAt }: DashboardMachine) => JSON.stringify([profile, id, heartbeatAt]);

export function PoolsPage({ profile, onMachine, token, removed, onRemoved }: {
  profile: string; onMachine: (machine: string) => void; token: number; removed: readonly string[]; onRemoved: (key: string) => void;
}) {
  const removal = useConfirmAction<DashboardMachine>();
  const read = usePolledRead(dashboardPaths.machines(profile), readDashboard, refreshMs.machines, token);
  const answer = read.value as DashboardMachines | undefined;
  if (!answer) return <div className="dash-pools">{read.error
    ? <ReadError error={read.error} retry={read.refresh} what="无法读取机器列表" /> : <Loading what="机器列表" />}</div>;
  if (answer.issue) return <div className="dash-pools">
    <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={read.refresh} /></div>;
  const machines = answer.admin ? answer.machines.filter(machine => !removed.includes(removalKey(profile, machine))) : [];
  return <div className="dash-pools">
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    {answer.admin ? <>
      <p className="dash-summary">{machines.length} 台机器 · 失联 {machines.filter(machine => machine.stale).length} · 心跳超过
        {` ${formatDuration(answer.staleAfter * 1000, true)} `}算失联{(() => {
          const reporting = machines.filter(machine => machine.live && !machine.stale);
          return reporting.length ? ` · 槽位 ${reporting.reduce((sum, machine) => sum + machine.live!.slots.busy, 0)}/${
            reporting.reduce((sum, machine) => sum + machine.live!.slots.max, 0)} · 已暂停接活 ${reporting.filter(machine => machine.live!.drain).length}` : '';
        })()}</p>
      <div className="dash-card dash-table-card">{machines.length ? <table className="dash-table" aria-label="机器">
        <thead><tr>{['机器', '操作者', '角色', '启动方式', '版本', '心跳', '槽位', '状态', '正在执行'].map(column => <th key={column} scope="col">{column}</th>)}
          <th scope="col" aria-label="操作" /></tr></thead>
        <tbody>{machines.map(machine => <tr key={machine.id} data-stale={machine.stale || undefined}>
          <th scope="row" data-label="机器">{machine.id}</th>
          <td data-label="操作者">{machine.operator ?? '—'}</td>
          <td data-label="角色">{machine.role ? roles[machine.role] ?? machine.role : '—'}</td>
          <td data-label="启动方式">{machine.launcher ?? '—'}</td>
          <td data-label="版本"><code>{machine.version ?? '—'}</code></td>
          <td data-label="心跳"><span className={machine.stale ? 'dash-bad' : undefined}>{heartbeat(machine)}</span></td>
          <td data-label="槽位">{slotsText(machine)}</td>
          <td data-label="状态">{machine.stale ? <span className="dash-bad">失联</span> : machine.live?.drain
            ? <span className="dash-warn">{drains[machine.live.drain] ?? machine.live.drain}</span> : machine.live ? '正常' : '—'}</td>
          <td data-label="正在执行">{machine.items.length ? <button type="button" className="dash-link" onClick={() => onMachine(machine.id)}>
            {machine.items.length} 张 ›</button> : '—'}</td>
          <td className={machine.stale ? 'dash-row-act' : undefined}>{machine.stale && <Button size="small" aria-label={`移除 ${machine.id}`}
            onClick={() => removal.ask(machine)}>移除</Button>}</td>
        </tr>)}</tbody>
      </table> : <p className="dash-empty">还没有机器向此 AIHub 报到。</p>}</div>
      <p className="dash-foot">用户与机器用户的密钥在设置里管理 <SettingsJump jump={{ to: 'users' }} /></p>
      <ConfirmActionDialog action={removal} title={`移除 ${removal.subject?.id}？`} confirmLabel="移除" danger={false}
        points={['从执行池的列表和失联计数里去掉。', '它跑过的工单和历史都留着。', '它再上线，会自己回到列表。']}
        onConfirm={async machine => {
          await removeMachine(profile, machine.id);
          onRemoved(removalKey(profile, machine));
        }} />
    </> : <>
      <p className="dash-banner" data-tone="note">执行池、心跳与槽位仅 AIHub 管理员可见；这里列出正在执行你可见工单的机器。</p>
      <div className="dash-card dash-table-card">{answer.holders.length ? <table className="dash-table" aria-label="机器">
        <thead><tr><th scope="col">机器</th><th scope="col">正在执行</th></tr></thead>
        <tbody>{answer.holders.map(holder => <tr key={holder.machine}>
          <th scope="row" data-label="机器">{holder.machine}</th>
          <td data-label="正在执行"><button type="button" className="dash-link" onClick={() => onMachine(holder.machine)}>
            {holder.items.length} 张 ›</button> <small>{holder.items.join('、')}</small></td>
        </tr>)}</tbody>
      </table> : <p className="dash-empty">目前没有机器在执行你可见的工单。</p>}</div>
      {answer.capped && <p className="dash-foot">运行中、暂停各只读了前 200 张，可能还有别的机器。</p>}
    </>}
  </div>;
}
