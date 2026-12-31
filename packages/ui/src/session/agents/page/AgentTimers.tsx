import { useState } from 'react';
import type { Agent, AgentTimer, AgentTimerRow, AgentTimers as AgentTimersState, Workspace } from '@polyforge/contract';
import { Button, ConfirmActionDialog, ErrorDetail, InlineSwitch, useAction, useConfirmAction } from '@polyforge/ui/kit/components';
import { zonedDayMinute } from '../../../kit/format.ts';
import { useNow } from '../../../kit/session-time.ts';
import type { SettingsHarnessDefaults } from '../../../models/index.ts';
import { directoryLabel, projectName, removedWorkspaceLabel } from '../../model/session-groups.ts';
import { onlyProject } from '../ProjectRows.tsx';
import { firstHarness } from './AgentPicks.tsx';
import type { AgentSessions } from './AgentRuns.tsx';
import { AgentTimerDialog } from './AgentTimerDialog.tsx';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'] as const;

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function toTimerInput(row: AgentTimerRow): AgentTimer {
  const { next: _next, last: _last, ...base } = row;
  return base;
}

function scheduleText(timer: AgentTimerRow) {
  if (timer.days?.length) {
    const names = [...timer.days].sort((a, b) => a - b).map(day => weekdays[day - 1]).join('、');
    return `每周${names} ${timer.at}`;
  }
  if (timer.every) return `每隔 ${timer.every} 小时`;
  return `每天 ${timer.at}`;
}

function placeText(timer: AgentTimerRow, workspaces: readonly Workspace[], onDuty: boolean) {
  const workspace = workspaces.find(item => item.path === timer.workspace);
  if (!workspace) {
    const base = `${directoryLabel(timer.workspace)}（${removedWorkspaceLabel}）`;
    return !onDuty && timer.project ? `${base} · ${projectName(timer.project)}` : base;
  }
  if (onDuty) return workspace.name;
  const project = timer.project || onlyProject(workspace);
  return project ? `${workspace.name} · ${projectName(project)}` : workspace.name;
}

function timerHeadLine(timer: AgentTimerRow, workspaces: readonly Workspace[], onDuty: boolean, localZone: string) {
  const zoneSuffix = timer.zone !== localZone ? `（${timer.zone}）` : '';
  return `${scheduleText(timer)}${zoneSuffix} · ${placeText(timer, workspaces, onDuty)}`;
}

function timerWhatLine(timer: AgentTimerRow) {
  return timer.text.split('\n', 1)[0] ?? '';
}

function effectiveAccess(agent: Agent, sessionDefaults?: readonly SettingsHarnessDefaults[]) {
  const harness = agent.models?.[0]?.harness;
  const defaults = harness ? sessionDefaults?.find(row => row.harness === harness) : firstHarness(sessionDefaults);
  return agent.access ?? defaults?.permission?.requested.id;
}

export function AgentTimers({ agent, entry, workspaces, sessions, sessionDefaults, onSave }: {
  agent: Agent;
  entry?: AgentTimersState;
  workspaces: Workspace[];
  sessions: Pick<AgentSessions, 'rows' | 'onOpen'>;
  sessionDefaults?: readonly SettingsHarnessDefaults[];
  onSave: (on: boolean, timers: AgentTimer[]) => Promise<unknown>;
}) {
  const now = useNow(30_000);
  const localZone = browserTimeZone();
  const on = entry?.on ?? false;
  const rows = entry?.timers ?? [];
  const onDuty = Boolean(agent.onDuty);
  const [dialog, setDialog] = useState<{ mode: 'add' } | { mode: 'edit'; timer: AgentTimerRow }>();
  const removing = useConfirmAction<AgentTimerRow>();
  const pausing = useAction();

  const askWarn = effectiveAccess(agent, sessionDefaults) === 'ask';
  const switchDesc = onDuty
    ? '按设好的时间，发给正在值守的会话。'
    : '按设好的时间自动开会话，发一句话开始做。';

  function togglePause(target: AgentTimerRow) {
    const nextRows = rows.map(row => {
      const base = toTimerInput(row);
      if (row.id !== target.id) return base;
      const { paused, ...rest } = base;
      return paused ? rest : { ...rest, paused: true as const };
    });
    void pausing.run(() => onSave(on, nextRows), { key: target.id });
  }

  async function saveTimer(timer: AgentTimer) {
    const exists = rows.some(row => row.id === timer.id);
    const nextRows = exists
      ? rows.map(row => row.id === timer.id ? timer : toTimerInput(row))
      : [...rows.map(toTimerInput), timer];
    await onSave(on, nextRows);
    setDialog(undefined);
  }

  function renderLast(timer: AgentTimerRow) {
    if (!timer.last) return <span>还没跑过</span>;
    const when = zonedDayMinute(timer.last.at, timer.zone, now);
    const label = timer.last.text ? `上次 ${when} · ${timer.last.text}` : `上次 ${when}`;
    const target = timer.last.session ? sessions.rows.find(row => row.id === timer.last!.session) : undefined;
    if (target) {
      const linkClass = timer.last.skipped ? 'agents-timer-link agents-timer-skip' : 'agents-timer-link';
      return <button type="button" className={linkClass} onClick={() => sessions.onOpen(target)}>{label}</button>;
    }
    return <span className={timer.last.skipped ? 'agents-timer-skip' : undefined}>{label}</span>;
  }

  function renderNext(timer: AgentTimerRow) {
    if (timer.paused) return '已暂停';
    if (!on || timer.next === undefined) return '没在跑';
    return `下次 ${zonedDayMinute(timer.next, timer.zone, now)}`;
  }

  const removeSubject = removing.subject;
  return <>
    <InlineSwitch className="agents-share" label="定时启动" description={switchDesc} checked={on}
      onChange={async next => { await onSave(next, rows.map(toTimerInput)); }} />
    {on && <div className="agents-timer-block">
      {askWarn && <p className="agents-timer-note" data-tone="amber" role="status">权限是「每件事先问」：到点后没人点确认，它会停在那里等。</p>}
      {onDuty && <p className="agents-timer-note">长期值守已开：到点会发给正在值守的会话，不另开新的。</p>}
      {pausing.error && <ErrorDetail className="desktop-form-error">{pausing.error}</ErrorDetail>}
      {rows.length > 0 ? <ol className="agents-timers">
        {rows.map(timer => <li key={timer.id} data-paused={timer.paused ? 'true' : undefined}>
          <p className="agents-timer-main">
            <span>{timerHeadLine(timer, workspaces, onDuty, localZone)}</span>
            {timer.paused && <span className="pf-tag">已暂停</span>}
          </p>
          <p className="agents-timer-what">{timerWhatLine(timer)}</p>
          <div className="agents-timer-meta">
            <span>{renderNext(timer)}</span>
            {renderLast(timer)}
          </div>
          <div className="agents-timer-ops">
            <Button kind="plain" size="small" busy={pausing.active === timer.id} disabled={pausing.busy}
              onClick={() => togglePause(timer)}>{timer.paused ? '恢复' : '暂停'}</Button>
            <Button kind="plain" size="small" onClick={() => setDialog({ mode: 'edit', timer })}>改</Button>
            <Button kind="plain" size="small" onClick={() => removing.ask(timer)}>删</Button>
          </div>
        </li>)}
      </ol> : <p className="agents-timer-empty">还没设定时器。</p>}
      <Button kind="plain" size="small" className="agents-add" onClick={() => setDialog({ mode: 'add' })}>＋ 加一个</Button>
    </div>}
    {dialog && <AgentTimerDialog agent={agent} initial={dialog.mode === 'edit' ? dialog.timer : undefined}
      workspaces={workspaces} browserZone={localZone} onClose={() => setDialog(undefined)} onSubmit={saveTimer} />}
    <ConfirmActionDialog action={removing} title="删掉这条定时器？" confirmLabel="删掉" result="已删掉定时器。"
      points={removeSubject ? [
        `「${timerHeadLine(removeSubject, workspaces, onDuty, localZone)} · ${timerWhatLine(removeSubject)}」会从列表里删掉。`,
        '已经开过的会话不受影响。',
      ] : []}
      onConfirm={async target => { await onSave(on, rows.filter(row => row.id !== target.id).map(toTimerInput)); }} />
  </>;
}
