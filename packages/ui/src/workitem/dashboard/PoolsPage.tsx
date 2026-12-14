// 执行池 (design v2 §6, dev.30 column; dev.31: slots and drain from the live view): no pools yet — an admin sees every
// machine the AIHub knows, flat, with its slots and whether it takes work; anyone else the machines that run a work item
// they may read. 「N 张 ›」 shows 执行 narrowed to that machine.
import type { DashboardMachine, DashboardMachines } from '@polyforge/contract';
import { laterText, liveUnsupportedText } from './model.ts';
import { formatDuration } from '../../kit/format.ts';
import { HostError } from '@polyforge/ui/kit/browser';
import { GapNote, Loading, ReadError, SettingsJump } from './parts.tsx';
import { dashboardPaths, readDashboard, refreshMs, usePolledRead } from './reads.ts';

const roles: Readonly<Record<string, string>> = { interactive: '收消息', runner: 'runner' };

/** Why a machine takes no new work, from its live summary's drain. */
const drains: Readonly<Record<string, string>> = { upgrade: '升级前已摘下', connection: '切换密钥中，暂不领新工单', remote: '已摘下' };

/** Its slots in use and in all, the queued submits after them; why none when its version sends no live summary. */
function slotsText(machine: DashboardMachine, unsupported: boolean) {
  if (machine.live) {
    const { busy, max, pending } = machine.live.slots;
    return `${busy}/${max}${pending ? ` · 等待 ${pending}` : ''}`;
  }
  return unsupported ? '—' : `该机器版本不上报${machine.version ? `（${machine.version}）` : ''}`;
}

function heartbeat(machine: DashboardMachine) {
  const age = machine.heartbeatAgeSeconds;
  if (machine.stale) return age === undefined ? '失联' : `失联 ${formatDuration(age * 1000, true)}`;
  return age === undefined ? '—' : `${formatDuration(age * 1000, true)}前`;
}

export function PoolsPage({ profile, onMachine, token }: { profile: string; onMachine: (machine: string) => void; token: number }) {
  const read = usePolledRead(dashboardPaths.machines(profile), readDashboard, refreshMs.machines, token);
  const answer = read.value as DashboardMachines | undefined;
  const note = <p className="dash-banner" data-tone="note">还没有执行池：按池分组、主机与 runner 的区分、harness 版本与能力标签
    {` ${laterText({ since: 'v0.4 M3', why: '要能力卡' })}`}。</p>;
  if (!answer) return <div className="dash-pools">{note}{read.error
    ? <ReadError error={read.error} retry={read.refresh} what="无法读取机器列表" /> : <Loading what="机器列表" />}</div>;
  if (answer.issue) return <div className="dash-pools">{note}
    <ReadError error={new HostError(answer.issue.error, { detail: answer.issue.detail })} retry={read.refresh} /></div>;
  return <div className="dash-pools">
    {note}
    <GapNote gap={answer} retry={read.refresh} />
    {read.error && <ReadError error={read.error} retry={read.refresh} what="刷新失败" />}
    {answer.admin ? <>
      {answer.live === 'unsupported' && <p className="dash-banner" data-tone="note">{liveUnsupportedText}（槽位与摘下状态也是）。</p>}
      <p className="dash-summary">{answer.machines.length} 台机器 · 失联 {answer.machines.filter(machine => machine.stale).length} · 心跳超过
        {` ${formatDuration(answer.staleAfter * 1000, true)} `}算失联{(() => {
          const reporting = answer.machines.filter(machine => machine.live && !machine.stale);
          return reporting.length ? ` · 槽位 ${reporting.reduce((sum, machine) => sum + machine.live!.slots.busy, 0)}/${
            reporting.reduce((sum, machine) => sum + machine.live!.slots.max, 0)} · 已摘下 ${reporting.filter(machine => machine.live!.drain).length}` : '';
        })()}</p>
      <div className="dash-card dash-table-card">{answer.machines.length ? <table className="dash-table" aria-label="机器">
        <thead><tr>{['机器', '操作者', '角色', '启动方式', '版本', '心跳', '槽位', '状态', '正在执行'].map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{answer.machines.map(machine => <tr key={machine.id} data-stale={machine.stale || undefined}>
          <th scope="row" data-label="机器">{machine.id}</th>
          <td data-label="操作者">{machine.operator ?? '—'}</td>
          <td data-label="角色">{machine.role ? roles[machine.role] ?? machine.role : '—'}</td>
          <td data-label="启动方式">{machine.launcher ?? '—'}</td>
          <td data-label="版本"><code>{machine.version ?? '—'}</code></td>
          <td data-label="心跳"><span className={machine.stale ? 'dash-bad' : undefined}>{heartbeat(machine)}</span></td>
          <td data-label="槽位">{slotsText(machine, answer.live === 'unsupported')}</td>
          <td data-label="状态">{machine.stale ? <span className="dash-bad">失联</span> : machine.live?.drain
            ? <span className="dash-warn">{drains[machine.live.drain] ?? machine.live.drain}</span> : machine.live ? '正常' : '—'}</td>
          <td data-label="正在执行">{machine.items.length ? <button type="button" className="dash-link" onClick={() => onMachine(machine.id)}>
            {machine.items.length} 张 ›</button> : '—'}</td>
        </tr>)}</tbody>
      </table> : <p className="dash-empty">还没有机器向此 AIHub 报到。</p>}</div>
      <p className="dash-foot">用户与机器用户的密钥在设置里管理 <SettingsJump jump={{ to: 'users' }} /></p>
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
