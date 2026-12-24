export type CardGroupValue = 'waiting' | 'running' | 'queue';
export type CardStatusValue = 'awaiting_answer' | 'stuck' | 'butler_down' | 'awaiting_analysis' | 'parked' | 'running' | 'butler_starting'
  | 'wrapping' | 'paused' | 'start_failed' | 'queued' | 'ready' | 'draft';
export type WorkItemDisplayStatus = CardStatusValue | 'awaiting_release' | 'done' | 'canceled' | 'failed';
export const cardGroups = [
  { value: 'waiting', label: '卡住了，等你' }, { value: 'running', label: '运行中' }, { value: 'queue', label: '队列' },
] as const satisfies readonly { value: CardGroupValue; label: string }[];
export const cardStatuses = [
  { value: 'awaiting_answer', label: '等你回答', group: 'waiting' }, { value: 'stuck', label: '停票等你', group: 'waiting' },
  { value: 'butler_down', label: '票管家没起来', group: 'waiting' }, { value: 'awaiting_analysis', label: '等你确认', group: 'queue' },
  { value: 'parked', label: '出错搁置', group: 'waiting' }, { value: 'running', label: '运行中', group: 'running' },
  { value: 'butler_starting', label: '票管家启动中', group: 'running' },
  { value: 'wrapping', label: '收尾中', group: 'running' }, { value: 'paused', label: '已暂停', group: 'running' },
  { value: 'start_failed', label: '没跑起来', group: 'queue' }, { value: 'queued', label: '排队中', group: 'queue' },
  { value: 'ready', label: '就绪', group: 'queue' }, { value: 'draft', label: '草稿', group: 'queue' },
] as const satisfies readonly { value: CardStatusValue; label: string; group: CardGroupValue }[];
/** The 队列 group's sections in the order they show, each with the statuses it holds. */
export const queueSections = [
  { value: 'line', label: '排队中', statuses: ['start_failed', 'queued', 'ready'] },
  { value: 'confirm', label: '等你确认', statuses: ['awaiting_analysis'] },
  { value: 'draft', label: '草稿', statuses: ['draft'] },
] as const satisfies readonly { value: string; label: string; statuses: readonly CardStatusValue[] }[];
export const workItemDisplayStatuses = [
  ...cardStatuses.filter(row => row.value !== 'draft').map(row => ({ value: row.value, label: row.label })),
  { value: 'awaiting_release', label: '等确认发布' }, { value: 'draft', label: '草稿' },
  { value: 'done', label: '已完成' }, { value: 'canceled', label: '已取消' }, { value: 'failed', label: '失败' },
] as const satisfies readonly { value: WorkItemDisplayStatus; label: string }[];
/** The AIHub statuses each display filter reads before the host filters the page by display status. */
export const displayStatusReads: Readonly<Record<WorkItemDisplayStatus, readonly string[]>> = {
  awaiting_answer: ['running', 'paused', 'wrapping'], paused: ['running', 'paused', 'wrapping'],
  stuck: ['running', 'paused', 'parked', 'wrapping'], butler_down: ['running', 'paused', 'wrapping'],
  butler_starting: ['running', 'paused', 'wrapping'],
  running: ['running', 'wrapping'], awaiting_analysis: ['needs_owner'], awaiting_release: ['needs_owner'],
  queued: ['ready'], ready: ['ready'], parked: ['parked', 'running', 'paused'], start_failed: ['ready', 'running', 'needs_owner'], wrapping: ['wrapping'], draft: ['draft'],
  done: ['done'], canceled: ['canceled'], failed: ['failed'],
};
/** Facts the host knows about one ticket; absent fields mean the host has no such record. */
export type LocalRunFacts = {
  wi: string; project: string; slug?: string;
  status: 'active' | 'needs_owner' | 'done' | 'fail';
  awaiting: 'butler' | 'session' | 'tool' | 'owner' | null;
  returnedToDraft: boolean; claimed: boolean; ownerPaused: boolean;
  /** The host parked the run after its butler twice made no progress. */
  stuck?: boolean;
  parkWhy?: string; unmappedReason?: string; failWhy?: string; reworkWhy?: string; finishReason?: string; step?: string;
  /** A test command of its step waits for the host's exclusive one. */
  gated?: boolean;
  /** The ticket butler's process state on this host, with why it is down. */
  butler?: { state: string; reason?: string };
};
export type LocalManualFacts = { wi: string; project: string; slug?: string; state: string };
/** A ticket this host is to run and has not opened: `reason` why it still waits, `failed` why its start failed. */
export type LocalSubmittedFacts = { wi: string; project: string; slug?: string; waiting: boolean; reason?: string; failed?: string;
  /** Nobody submitted it: the host starts it by the project's auto_run, as of its last read of the ready queue. */
  auto?: true;
};
/** What one Cell reports to the work-item service for state derivation. */
export type LocalCardFacts = {
  runs: LocalRunFacts[]; manual: LocalManualFacts[]; submitted: LocalSubmittedFacts[];
  questions: string[];
  /** The projects whose ready tickets this host starts by itself. */
  autoRun?: string[];
};
export const emptyLocalCardFacts = (): LocalCardFacts => ({ runs: [], manual: [], submitted: [], questions: [] });
export type CardStatusFacts = {
  aiStatus?: string; versionTicket?: boolean; submitted?: Pick<LocalSubmittedFacts, 'reason' | 'failed'>;
  /** A ready ticket the host starts by itself once its predecessors are done. */
  behind?: boolean;
  hasQuestion?: boolean; manualState?: 'executing' | 'paused';
  run?: Omit<LocalRunFacts, 'wi' | 'project' | 'slug' | 'step'>;
};
/** What 「重试」 on a card does: submit the ticket again, or restart its butler. */
export type CardRetry = 'submit' | 'butler';
export type CardState = { status: CardStatusValue; group: CardGroupValue; reason?: string; retry?: CardRetry };
/** The first matching row of the status table, or undefined when no row makes a card. */
export function deriveCardStatus(facts: CardStatusFacts): CardState | undefined {
  if (facts.versionTicket) return undefined;
  const run = facts.run;
  const local = run && !run.returnedToDraft && (run.claimed || facts.aiStatus === 'paused' || facts.aiStatus === 'parked');
  if (local && run) {
    if ((run.status === 'done' || run.status === 'fail') && run.claimed) {
      const reason = run.status === 'fail' ? (run.finishReason ?? run.failWhy ?? '运行失败') : run.finishReason;
      return { status: 'wrapping', group: 'running', ...(reason ? { reason } : {}) };
    }
    // Before the question: the host asks its own after this park.
    if (run.stuck) return { status: 'stuck', group: 'waiting' };
    if (facts.hasQuestion) return { status: 'awaiting_answer', group: 'waiting' };
    if (run.ownerPaused) return { status: 'paused', group: 'running' };
    const park = run.parkWhy && /^(engine|env): /.test(run.parkWhy) ? run.parkWhy : undefined;
    if (park || run.unmappedReason || facts.aiStatus === 'parked') {
      const reason = park ?? run.unmappedReason;
      return { status: 'parked', group: 'waiting', ...(reason ? { reason } : {}) };
    }
    if (run.status === 'needs_owner') {
      return { status: 'awaiting_answer', group: 'waiting', ...(run.reworkWhy ? { reason: `返工次数已用完：${run.reworkWhy}` } : {}) };
    }
    if (run.status === 'active' && (run.butler?.state === 'stopped' || run.butler?.state === 'no-model')) {
      return { status: 'butler_down', group: 'waiting', reason: run.butler.reason ?? run.butler.state, retry: 'butler' };
    }
    if (run.status === 'active' && (run.butler?.state === 'starting' || run.butler?.state === 'restarting')) {
      return { status: 'butler_starting', group: 'running' };
    }
    if (run.status === 'active') return { status: 'running', group: 'running', ...(run.gated ? { reason: '等全套门禁跑完' } : {}) };
  }
  if (facts.manualState === 'executing') return { status: 'running', group: 'running' };
  if (facts.manualState === 'paused') return { status: 'paused', group: 'running' };
  if (facts.submitted?.failed) return { status: 'start_failed', group: 'queue', reason: facts.submitted.failed, retry: 'submit' };
  if (facts.submitted) return { status: 'queued', group: 'queue', ...(facts.submitted.reason ? { reason: facts.submitted.reason } : {}) };
  if (facts.behind) return { status: 'queued', group: 'queue' };
  if (facts.aiStatus === 'needs_owner') return { status: 'awaiting_analysis', group: 'queue' };
  if (facts.aiStatus === 'ready' || facts.aiStatus === 'draft') return { status: facts.aiStatus, group: 'queue' };
  if (facts.aiStatus === 'parked' && !local) return { status: 'parked', group: 'waiting' };
  return undefined;
}
/** A work item row's display status: the card table first, then the AIHub status fallback. */
export function deriveWorkItemStatus(facts: CardStatusFacts): WorkItemDisplayStatus {
  if (!facts.versionTicket) {
    const card = deriveCardStatus(facts);
    if (card) return card.status;
  }
  switch (facts.aiStatus) {
    case 'draft': return 'draft';
    case 'needs_owner': return 'awaiting_release';
    case 'ready': case 'running': case 'paused': case 'parked': case 'wrapping': case 'done': case 'canceled': case 'failed':
      return facts.aiStatus;
    default: return 'draft';
  }
}
