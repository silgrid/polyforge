import { useEffect, useId, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type {
  Automation,
  AutomationChange,
  AutomationExistingChoice,
  AutomationTrialEvent,
  AutomationsReply,
} from '@polyforge/contract';
import {
  absoluteTime,
  dateMinute,
  isCustom,
  lineCount,
  useHighlightedCode,
  zonedDayMinute,
} from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, LibraryHead, toast, useClosed } from '@polyforge/ui/kit/components';
import '../kit/code-highlight.css';
import { useAutomationDetail } from './api.ts';
import { ExistingEventsDialog, UntriedEnableDialog } from './AutomationEnableDialogs.tsx';
import { AutomationEvents } from './AutomationEvents.tsx';
import { AutomationRuns } from './AutomationRuns.tsx';
import {
  automationTags,
  automationVersionLabel,
  existingEventsFromError,
  scheduleDetailText,
} from './model.ts';

type EnablePrompt =
  | { kind: 'existing'; events: AutomationTrialEvent[] }
  | { kind: 'untried' };

function scheduleZone(schedule: Automation['schedule']): string | undefined {
  if ('zone' in schedule) return schedule.zone;
  return undefined;
}

function nextTimeText(automation: Automation): string | undefined {
  if (automation.nextAt === undefined) return undefined;
  const zone = scheduleZone(automation.schedule);
  return zone ? zonedDayMinute(automation.nextAt, zone) : dateMinute(automation.nextAt);
}

function ScriptCard({ script }: { script: string }) {
  const highlighted = useHighlightedCode(script, 'typescript');
  const [expanded, setExpanded] = useState(false);
  const lines = lineCount(script);
  const foldable = lines > 18;

  return <section className="automation-card automation-script" aria-label="脚本">
    <header>
      <h2>脚本</h2>
      <span className="pf-tag">main.ts</span>
      <small className="automation-script-lines">{lines} 行 · 只读</small>
    </header>
    <div className="automation-script-wrap" data-clamped={(foldable && !expanded) || undefined}>
      <pre className="automation-code-box code-highlight"><code>{highlighted ?? script}</code></pre>
    </div>
    {foldable && <button
      type="button"
      className="shell-button automation-script-toggle"
      aria-expanded={expanded}
      onClick={() => setExpanded(open => !open)}
    >
      {expanded ? '收起脚本' : '展开全部脚本'}
    </button>}
  </section>;
}

function PlanCard({ automation }: { automation: Automation }) {
  const nextLabel = nextTimeText(automation);
  const nextHeading = automation.schedule.kind === 'continuous' ? '下次重启' : '下次运行';
  const timeoutText = automation.schedule.kind === 'continuous'
    ? '持续运行，不设单次超时'
    : `${automation.timeoutMinutes ?? 30} 分钟`;

  return <section className="automation-card automation-plan" aria-label="计划和 topic">
    <header><h2>计划和 topic</h2></header>
    <dl className="automation-facts">
      <div>
        <dt>执行计划</dt>
        <dd>{scheduleDetailText(automation.schedule)}</dd>
      </div>
      {nextLabel && <div>
        <dt>{nextHeading}</dt>
        <dd>
          <time dateTime={new Date(automation.nextAt!).toISOString()} title={absoluteTime(automation.nextAt!)}>
            {nextLabel}
          </time>
        </dd>
      </div>}
      <div>
        <dt>单次超时</dt>
        <dd>{timeoutText}</dd>
      </div>
      {(automation.consecutiveFailures ?? 0) > 0 && <div>
        <dt>连续失败</dt>
        <dd className="automation-danger-text">{automation.consecutiveFailures} 次</dd>
      </div>}
      <div>
        <dt>会发的 topic</dt>
        <dd>
          {automation.topics.length > 0
            ? <span className="automation-topic-list">
              {automation.topics.map(topic => <code key={topic} className="automation-topic">{topic}</code>)}
            </span>
            : <span className="automation-muted">未声明（只执行，或使用 default）</span>}
        </dd>
      </div>
    </dl>
    <p className="automation-env-note">
      脚本只带主机白名单环境变量，自定义环境变量不会传入；需登录的工具（如 gh、git）请使用本机已登录状态。
    </p>
  </section>;
}

export function AutomationDetail({
  automation,
  change,
  onDelete,
  onBack,
}: {
  automation: Automation;
  change: (input: AutomationChange) => Promise<AutomationsReply>;
  onDelete: () => void;
  onBack: () => void;
}) {
  const closed = useClosed();
  const [detailTick, setDetailTick] = useState(0);
  const [written, setWritten] = useState<Automation>();
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string>();
  const [prompt, setPrompt] = useState<EnablePrompt>();
  const [promptError, setPromptError] = useState<string>();
  const switchId = useId();
  const { detail, synced, error: detailError, reload: reloadDetail } = useAutomationDetail(
    automation.id,
    detailTick,
    Boolean((written ?? automation).running),
  );

  useEffect(() => {
    if (written && synced) setWritten(undefined);
  }, [written, synced]);

  const syncing = written !== undefined && !synced && !detailError;
  const live = written && !synced ? written : detail?.automation ?? automation;
  const runs = written && !synced ? written.runs ?? detail?.runs ?? [] : detail?.runs ?? live.runs ?? [];
  const events = detail?.events ?? [];
  const tags = automationTags(live);
  const versionLabel = automationVersionLabel(live);

  function recordWrite(reply: AutomationsReply) {
    const updated = reply.automations.find(row => row.id === automation.id);
    if (updated) setWritten(updated);
    setDetailTick(count => count + 1);
  }

  async function applyEnable(existing?: AutomationExistingChoice) {
    setToggleBusy(true);
    setToggleError(undefined);
    setPromptError(undefined);
    try {
      const reply = await change({ action: 'enable', id: live.id, ...(existing && { existing }) });
      if (closed.current) {
        toast(`已启用「${live.name}」。`);
        return;
      }
      recordWrite(reply);
      setPrompt(undefined);
      toast(`已启用「${live.name}」。`);
    } catch (caught) {
      if (closed.current) return;
      const conflict = existingEventsFromError(caught);
      if (conflict) {
        setPrompt({ kind: 'existing', events: conflict });
        return;
      }
      const message = errorText(caught);
      if (prompt) setPromptError(message);
      else setToggleError(message);
    } finally {
      if (!closed.current) setToggleBusy(false);
    }
  }

  async function applyDisable() {
    setToggleBusy(true);
    setToggleError(undefined);
    try {
      const reply = await change({ action: 'disable', id: live.id });
      if (closed.current) {
        toast(`已停用「${live.name}」。`);
        return;
      }
      recordWrite(reply);
      toast(`已停用「${live.name}」。`);
    } catch (caught) {
      if (!closed.current) setToggleError(errorText(caught));
    } finally {
      if (!closed.current) setToggleBusy(false);
    }
  }

  function handleSwitch(checked: boolean) {
    if (toggleBusy || syncing) return;
    setToggleError(undefined);
    setPromptError(undefined);
    if (!checked) {
      void applyDisable();
      return;
    }
    if (!live.trial) {
      setPrompt({ kind: 'untried' });
      return;
    }
    void applyEnable();
  }

  const enableControl = <label className="automation-switch-control" htmlFor={switchId}>
    <input
      id={switchId}
      type="checkbox"
      role="switch"
      aria-label={`启用 ${live.name}`}
      checked={live.enabled}
      disabled={toggleBusy || syncing}
      onChange={event => handleSwitch(event.target.checked)}
    />
    <span>{live.enabled ? '已启用' : '已停用'}</span>
  </label>;

  return <section className="agents-detail" aria-label="自动化详情">
    <LibraryHead
      title={live.name}
      tags={tags}
      version={versionLabel}
      face={<span className="agents-face" data-face={[...live.name][0]} data-own={isCustom(live) || undefined} aria-hidden="true" />}
      note={<>{live.origin ? `${live.origin.hub} · ` : ''}<code>{live.id}</code>{live.note && ` · ${live.note}`}</>}
      onBack={onBack}
      use={enableControl}
      onDelete={onDelete}
    />
    {toggleError && <ErrorDetail className="desktop-form-error">{toggleError}</ErrorDetail>}
    {detailError && <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{detailError}</ErrorDetail>
      <Button size="small" onClick={reloadDetail}>重试</Button>
    </div>}
    <div className="automation-cols">
      <div className="automation-main-col">
        <ScriptCard key={live.id} script={live.script} />
        <AutomationRuns key={`${live.id}-runs`} automationId={live.id} runs={runs} />
        <AutomationEvents events={events} />
      </div>
      <aside className="automation-side-col">
        <PlanCard automation={live} />
      </aside>
    </div>
    {prompt?.kind === 'existing' && <ExistingEventsDialog
      automation={live}
      events={prompt.events}
      busy={toggleBusy}
      error={promptError}
      onConfirm={choice => void applyEnable(choice)}
      onClose={() => { if (!toggleBusy) setPrompt(undefined); }}
    />}
    {prompt?.kind === 'untried' && <UntriedEnableDialog
      automation={live}
      busy={toggleBusy}
      error={promptError}
      onConfirm={() => void applyEnable()}
      onClose={() => { if (!toggleBusy) setPrompt(undefined); }}
    />}
  </section>;
}
