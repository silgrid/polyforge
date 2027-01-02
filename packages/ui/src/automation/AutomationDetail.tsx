import { useEffect, useId, useMemo, useState } from 'react';
import { errorText, hasNews, onlineMark } from '@polyforge/contract';
import type {
  Automation,
  AutomationChange,
  AutomationDraft,
  AutomationExistingChoice,
  AutomationRun,
  AutomationTrialEvent,
  ShareRow,
} from '@polyforge/contract';
import {
  absoluteTime,
  dateMinute,
  isCustom,
  lineCount,
  readShareContent,
  shareAuthor,
  useHighlightedCode,
  zonedDayMinute,
} from '@polyforge/ui/kit/browser';
import type { SharesState } from '@polyforge/ui/kit/browser';
import {
  Button,
  ChoiceError,
  ErrorDetail,
  LibraryHead,
  ShareUpdate,
  toast,
  useAction,
  useClosed,
  useVersions,
  VersionDialog,
  VersionHistory,
  versionName,
} from '@polyforge/ui/kit/components';
import type { VersionAnswer } from '@polyforge/ui/kit/components';
import '../kit/code-highlight.css';
import { readAutomationVersions, useAutomationDetail } from './api.ts';
import type { AutomationChangeResult } from './api.ts';
import { automationDraftStore } from './draft/index.ts';
import { ExistingEventsDialog, UntriedEnableDialog } from './AutomationEnableDialogs.tsx';
import { AutomationEvents } from './AutomationEvents.tsx';
import type { ActiveListenerInfo } from './AutomationEvents.tsx';
import { AutomationRuns } from './AutomationRuns.tsx';
import { AutomationTrialCard } from './AutomationTrialCard.tsx';
import {
  automationTags,
  automationVersionParts,
  existingEventsFromError,
  scheduleDetailText,
} from './model.ts';
import { isAutomationFailed } from './status/index.ts';

type EnablePrompt =
  | { kind: 'existing'; events: AutomationTrialEvent[] }
  | { kind: 'review'; untried: boolean; reviewScript: boolean };

function nextTimeText(automation: Automation): string | undefined {
  if (automation.nextAt === undefined) return undefined;
  const zone = 'zone' in automation.schedule ? automation.schedule.zone : undefined;
  return zone ? zonedDayMinute(automation.nextAt, zone) : dateMinute(automation.nextAt);
}

function historyNoteOf(shares: SharesState | undefined): string {
  const oldNotes = (shares?.hubs ?? [])
    .filter(hub => hub.old || hub.error?.includes('还不支持自动化'))
    .map(hub => hub.old ? `AIHub ${hub.hub} 版本过低，暂不支持公开。` : `${hub.hub}：${hub.error}。`);
  return oldNotes.length > 0 && (shares?.readyHubs.length ?? 0) === 0
    ? `切换版本后按新脚本运行。${oldNotes.join(' ')}`
    : '切换版本后按新脚本运行。';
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
      <div><dt>执行计划</dt><dd>{scheduleDetailText(automation.schedule)}</dd></div>
      {nextLabel && <div>
        <dt>{nextHeading}</dt>
        <dd>
          <time dateTime={new Date(automation.nextAt!).toISOString()} title={absoluteTime(automation.nextAt!)}>
            {nextLabel}
          </time>
        </dd>
      </div>}
      <div><dt>单次超时</dt><dd>{timeoutText}</dd></div>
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
    <p className="automation-env-note">脚本无法读取自定义环境变量；gh、git 使用此主机已登录的账号。</p>
  </section>;
}

function EnableDialogs({
  live,
  prompt,
  author,
  busy,
  error,
  canTrial,
  onEnable,
  onTrial,
  onClose,
}: {
  live: Automation;
  prompt?: EnablePrompt;
  author?: string;
  busy: boolean;
  error?: string;
  canTrial: boolean;
  onEnable: (choice?: AutomationExistingChoice) => void;
  onTrial: () => void;
  onClose: () => void;
}) {
  if (!prompt) return null;
  if (prompt.kind === 'existing') {
    return <ExistingEventsDialog name={live.name} mode="enable" events={prompt.events} busy={busy} error={error}
      onConfirm={onEnable} onClose={onClose} />;
  }
  return <UntriedEnableDialog automation={live} untried={prompt.untried} reviewScript={prompt.reviewScript}
    author={author} busy={busy} error={error} onTrial={prompt.untried && canTrial ? onTrial : undefined}
    onConfirm={() => onEnable()} onClose={onClose} />;
}

function draftDiffersFromLive(draft: AutomationDraft, live: Automation): boolean {
  if (draft.problem || automationDraftStore.hasPending(draft.id)) return true;
  const view = automationDraftStore.view(draft);
  return view.script !== live.script || JSON.stringify(view.schedule) !== JSON.stringify(live.schedule);
}

function detailRefreshKey(writeRev: number, automation: Automation): string {
  const run = automation.lastRun;
  return [
    writeRev,
    automation.version ?? '',
    automation.origin?.hash ?? '',
    automation.shared?.length ?? 0,
    automation.running ? 1 : 0,
    run?.id ?? '',
    run?.status ?? '',
  ].join(':');
}

function shownFailureStartedAt(input: {
  visible: boolean;
  synced: boolean;
  detailError?: string;
  automation: Automation;
  live: Automation;
  runs: readonly AutomationRun[];
}): number | undefined {
  if (!input.visible || !input.synced || input.detailError || !isAutomationFailed(input.live)) return undefined;
  const latest = input.runs[0];
  if (!latest || latest.id !== input.live.lastRun?.id || latest.id !== input.automation.lastRun?.id) return undefined;
  return latest.startedAt;
}

function useMarkSeenFailure(
  id: string,
  shownFailureAt: number | undefined,
  onSeenFailure?: (id: string, seenAt: number) => void,
) {
  useEffect(() => {
    if (shownFailureAt === undefined || !onSeenFailure) return;
    const mark = () => {
      if (document.visibilityState === 'visible') onSeenFailure(id, shownFailureAt);
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [id, shownFailureAt, onSeenFailure]);
}

export function AutomationDetail({
  automation, draft, writing, writeRev, detailVisible = true, shares, agentNames, activeListeners,
  opening, change, onReload, onSeenFailure, onEdit, onDelete, onBack, onOpenSession,
}: {
  automation: Automation;
  draft?: AutomationDraft;
  writing: boolean;
  writeRev: number;
  detailVisible?: boolean;
  shares?: SharesState;
  agentNames?: ReadonlyMap<string, string>;
  activeListeners?: ReadonlyMap<string, ActiveListenerInfo>;
  opening?: boolean;
  change: (input: AutomationChange) => Promise<AutomationChangeResult>;
  onReload: () => void;
  onSeenFailure?: (id: string, seenAt: number) => void;
  onEdit: () => void;
  onDelete: () => void;
  onBack: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const closed = useClosed();
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string>();
  const [prompt, setPrompt] = useState<EnablePrompt>();
  const [promptError, setPromptError] = useState<string>();
  const trialAction = useAction();
  const switchId = useId();
  const refreshKey = detailRefreshKey(writeRev, automation);
  const { detail, synced, error: detailError, reload: reloadDetail } = useAutomationDetail(
    automation.id,
    refreshKey,
    Boolean(automation.running) || automation.trial?.status === 'running' || draft?.trial?.status === 'running',
  );

  const syncing = writeRev > 0 && !synced && !detailError;
  const busy = toggleBusy || writing || syncing;
  const live = !synced ? automation : detail?.automation ?? automation;
  const runs = !synced ? automation.runs ?? detail?.runs ?? [] : detail?.runs ?? live.runs ?? [];
  const shownFailureAt = shownFailureStartedAt({ visible: detailVisible, synced, detailError, automation, live, runs });
  useMarkSeenFailure(live.id, shownFailureAt, onSeenFailure);
  const events = detail?.events ?? [];
  const liveTrial = live.trial;
  const liveTrialRunning = liveTrial?.status === 'running';
  const anyTrialRunning = liveTrialRunning || draft?.trial?.status === 'running' || trialAction.isBusy('start');
  const hasDifferentDraft = Boolean(draft && draftDiffersFromLive(draft, live));
  const enableBlockedByTrial = !live.enabled && anyTrialRunning;

  const versionSubject = useMemo(
    () => ({ id: live.id, name: live.name, builtin: false as const, version: live.version, origin: live.origin, shared: live.shared }),
    [live.id, live.name, live.version, live.origin, live.shared],
  );
  const sendVersion = async (input: VersionAnswer) => {
    try {
      await change(input);
    } catch (caught) {
      if (closed.current) toast(`「${live.name}」保存失败：${errorText(caught)}`, { tone: 'error' });
      throw caught;
    }
  };
  const versions = useVersions(versionSubject, readAutomationVersions, sendVersion);
  const shareRows: readonly ShareRow[] = shares?.rows ?? [];
  const shareNews = hasNews('automation', live.origin, shareRows, live.shared);
  const author = live.origin ? shareAuthor(live.origin, shares) : undefined;
  const currentShared = versions.history?.versions.find(row => row.version === live.version)?.shared;
  const published = onlineMark('automation', currentShared, live.id, shareRows).length > 0;
  const tags = automationTags(live, { author, published, shareRows });
  const versionLabel = live.version || live.origin ? versionName(versionSubject, live.version) : undefined;

  async function applyEnable(existing?: AutomationExistingChoice) {
    setToggleBusy(true);
    setToggleError(undefined);
    setPromptError(undefined);
    try {
      await change({ action: 'enable', id: live.id, ...(existing && { existing }) });
      if (!closed.current) setPrompt(undefined);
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
      await change({ action: 'disable', id: live.id });
      toast(`已停用「${live.name}」。`);
    } catch (caught) {
      if (!closed.current) setToggleError(errorText(caught));
    } finally {
      if (!closed.current) setToggleBusy(false);
    }
  }

  function startTrial() {
    if (hasDifferentDraft) return;
    setPrompt(undefined);
    void trialAction.run(() => change({ action: 'trial', id: live.id }), { key: 'start' });
  }

  function stopTrial() {
    void trialAction.run(() => change({ action: 'trial-stop', id: live.id }), { key: 'stop' });
  }

  function handleSwitch(checked: boolean) {
    if (busy || (checked && anyTrialRunning)) return;
    setToggleError(undefined);
    setPromptError(undefined);
    if (!checked) {
      void applyDisable();
      return;
    }
    const untried = !liveTrial;
    const reviewScript = Boolean(live.origin && runs.length === 0 && !live.lastRun);
    if (untried || reviewScript) {
      setPrompt({ kind: 'review', untried, reviewScript });
      return;
    }
    void applyEnable();
  }

  const refreshAll = () => {
    onReload();
    reloadDetail();
  };

  return <section className="agents-detail" aria-label="自动化详情">
    <LibraryHead
      title={live.name}
      tags={tags}
      version={versionLabel}
      face={<span className="agents-face" data-face={[...live.name][0]} data-own={isCustom(live) || undefined} aria-hidden="true" />}
      note={<>{live.origin ? `${live.origin.hub} · ` : ''}<code>{live.id}</code>{live.note && ` · ${live.note}`}</>}
      onBack={onBack}
      use={<div className="automation-switch-wrap">
        <label className="automation-switch-control" htmlFor={switchId}
          title={enableBlockedByTrial ? '试跑进行中，结束后再启用' : undefined}>
          <input id={switchId} type="checkbox" role="switch" aria-label={`启用 ${live.name}`}
            checked={live.enabled} disabled={busy || enableBlockedByTrial}
            onChange={event => handleSwitch(event.target.checked)} />
          <span>{live.enabled ? '已启用' : '已停用'}</span>
        </label>
        {enableBlockedByTrial && <small className="automation-switch-hint" role="status">试跑进行中，结束后再启用</small>}
      </div>}
      onEdit={onEdit}
      editBusy={opening}
      extra={liveTrialRunning && !hasDifferentDraft
        ? <Button kind="danger-outline" busy={trialAction.isBusy('stop')} onClick={stopTrial}>停止试跑</Button>
        : <Button busy={trialAction.isBusy('start')} disabled={hasDifferentDraft || trialAction.busy}
            title={hasDifferentDraft ? '有未保存的修改，到编辑页试跑' : undefined} onClick={startTrial}>试跑</Button>}
      onDelete={onDelete}
    />
    {shareNews && shares && <ShareUpdate subject={versionSubject} news={shareNews} shares={shares}
      versions={versions} onChanged={refreshAll} />}
    {!versions.viewed && <ChoiceError versions={versions} />}
    {toggleError && <ErrorDetail className="desktop-form-error">{toggleError}</ErrorDetail>}
    {detailError && <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{detailError}</ErrorDetail>
      <Button size="small" onClick={reloadDetail}>重试</Button>
    </div>}
    <div className="automation-cols">
      <div className="automation-main-col">
        <AutomationTrialCard
          trial={liveTrial}
          error={trialAction.error}
          notice={hasDifferentDraft && <div className="automation-trial-notice">
            <span className="automation-inline-note">有未保存的修改，到编辑页试跑。</span>
            <Button size="small" onClick={onEdit}>去编辑页</Button>
          </div>}
        />
        <ScriptCard key={live.id} script={live.script} />
        <AutomationRuns key={`${live.id}-runs`} automationId={live.id} runs={runs} />
        <AutomationEvents events={events} agentNames={agentNames} activeListeners={activeListeners}
          onOpenSession={onOpenSession} onRetrySuccess={reloadDetail} />
        <VersionHistory subject={versionSubject} versions={versions} shares={shares} onShareChanged={refreshAll}
          note={historyNoteOf(shares)} />
      </div>
      <aside className="automation-side-col">
        <PlanCard automation={live} />
      </aside>
    </div>
    <EnableDialogs live={live} prompt={prompt} author={author} busy={toggleBusy} error={promptError}
      canTrial={!hasDifferentDraft} onEnable={choice => void applyEnable(choice)} onTrial={startTrial}
      onClose={() => { if (!toggleBusy) setPrompt(undefined); }} />
    <VersionDialog subject={versionSubject} versions={versions} parts={automationVersionParts} shareNews={shareNews} shares={shares}
      readShareCompare={(news, signal) => readShareContent({
        kind: 'automation', hub: news.hub, user: news.user_id, item: news.item, as: live.id,
      }, signal).then(reply => reply.compare)}
      onShareChanged={refreshAll} />
  </section>;
}
