export const ownerPausedWhy = 'owner 暂停';
export const missingWorkflowReason = '这个工作流已经去掉，到会话里换一个';
export type CardGroupValue = 'waiting' | 'running' | 'queue';
export type CardStatusValue = 'awaiting_answer' | 'stuck' | 'butler_down' | 'awaiting_check' | 'awaiting_analysis' | 'parked' | 'running'
  | 'butler_starting' | 'wrapping' | 'paused' | 'start_failed' | 'queued' | 'ready' | 'draft';
export type WorkItemDisplayStatus = CardStatusValue | 'done' | 'canceled' | 'failed';
export const cardGroups = [
  { value: 'waiting', label: '卡住了，等你' }, { value: 'running', label: '运行中' }, { value: 'queue', label: '队列' },
] as const satisfies readonly { value: CardGroupValue; label: string }[];
export const cardStatuses = [
  { value: 'awaiting_answer', label: '等你答复', group: 'waiting' }, { value: 'stuck', label: '没有进展，等你答复', group: 'waiting' },
  { value: 'butler_down', label: '启动智能体没起来', group: 'waiting' }, { value: 'awaiting_check', label: '等你核对', group: 'queue' },
  { value: 'awaiting_analysis', label: '等你确认', group: 'queue' },
  { value: 'parked', label: '出错搁置', group: 'waiting' }, { value: 'running', label: '运行中', group: 'running' },
  { value: 'butler_starting', label: '启动智能体启动中', group: 'running' },
  { value: 'wrapping', label: '收尾中', group: 'running' }, { value: 'paused', label: '已暂停', group: 'running' },
  { value: 'start_failed', label: '启动失败', group: 'queue' }, { value: 'queued', label: '排队中', group: 'queue' },
  { value: 'ready', label: '就绪', group: 'queue' }, { value: 'draft', label: '草稿', group: 'queue' },
] as const satisfies readonly { value: CardStatusValue; label: string; group: CardGroupValue }[];
export const queueSections = [
  { value: 'line', label: '排队中', statuses: ['start_failed', 'queued', 'ready'] },
  { value: 'check', label: '等你核对', statuses: ['awaiting_check'] },
  { value: 'confirm', label: '等你确认', statuses: ['awaiting_analysis'] },
  { value: 'draft', label: '草稿', statuses: ['draft'] },
] as const satisfies readonly { value: string; label: string; statuses: readonly CardStatusValue[] }[];
export const workItemDisplayStatuses = [
  ...cardStatuses.map(({ value, label }) => ({ value, label })),
  { value: 'done', label: '已完成' }, { value: 'canceled', label: '已取消' }, { value: 'failed', label: '失败' },
] as const satisfies readonly { value: WorkItemDisplayStatus; label: string }[];
export const displayStatusReads: Readonly<Record<WorkItemDisplayStatus, readonly string[]>> = {
  awaiting_answer: ['running', 'paused', 'wrapping'], paused: ['running', 'paused', 'wrapping'],
  stuck: ['running', 'paused', 'parked', 'wrapping'], butler_down: ['running', 'paused', 'wrapping'],
  butler_starting: ['running', 'paused', 'wrapping'],
  running: ['running', 'wrapping'], awaiting_check: ['ready'], awaiting_analysis: ['needs_owner'],
  queued: ['ready'], ready: ['ready'], parked: ['parked', 'running', 'paused'], start_failed: ['ready', 'running', 'needs_owner'], wrapping: ['wrapping'], draft: ['draft'],
  done: ['done'], canceled: ['canceled'], failed: ['failed'],
};
export type QuotaWait = { step: string; until: string };
export type LocalRunFacts = {
  wi: string; project: string; slug?: string;
  workflow?: string; workflowVersion?: string; stepIndex?: number; stepCount?: number;
  status: 'active' | 'needs_owner' | 'done' | 'fail';
  awaiting: 'butler' | 'session' | 'tool' | 'owner' | null;
  returnedToDraft: boolean; claimed: boolean; ownerPaused: boolean;
  stuck?: boolean;
  unmappedReason?: string; failWhy?: string; reworkWhy?: string; finishReason?: string; step?: string; opener?: string; openerName?: string;
  gated?: string;
  quota?: QuotaWait;
  butler?: { state: string; reason?: string; sessionId?: string };
};
export type LocalManualFacts = { wi: string; project: string; slug?: string; state: string };
export type LocalSubmittedFacts = {
  wi: string; project: string; slug?: string;
  waiting: boolean; claimed?: boolean; reason?: string; failed?: string;
};
export type LocalQueueFacts = {
  project: string;
  closed?: string;
  unread?: string;
  tickets?: { wi: string; reason?: string }[];
};
export type LocalCardFacts = {
  runs: LocalRunFacts[]; manual: LocalManualFacts[]; submitted: LocalSubmittedFacts[];
  questions: string[];
  queues?: LocalQueueFacts[];
};
export const emptyLocalCardFacts = (): LocalCardFacts => ({ runs: [], manual: [], submitted: [], questions: [] });
export type CardStatusFacts = {
  aiStatus?: string;
  bySession?: boolean;
  missingWorkflow?: boolean;
  submitted?: Pick<LocalSubmittedFacts, 'waiting' | 'claimed' | 'reason' | 'failed'>;
  ready?: Pick<LocalQueueFacts, 'closed' | 'unread'> & {
    workflow: boolean; blockers: readonly Blocker[];
    waitsOnOwner?: boolean;
    read: boolean; listed?: { reason?: string };
  };
  hasQuestion?: boolean; manualState?: 'executing' | 'paused';
  run?: Omit<LocalRunFacts, 'wi' | 'project' | 'slug' | 'step'>;
};
export type CardRetry = 'submit' | 'butler';
export type CardState = { status: CardStatusValue; group: CardGroupValue; reason?: string; retry?: CardRetry; quota?: QuotaWait };
export type Blocker = { slug: string; status: string };
const ended: Record<string, string> = { failed: '已失败', canceled: '已取消' };
export function waitingWords(blockers: readonly Blocker[]): string | undefined {
  const open = blockers.filter(({ status }) => !ended[status]).map(({ slug }) => slug);
  return [...blockers.filter(({ status }) => ended[status]).map(({ slug, status }) => `前置工单 ${slug} ${ended[status]}`),
    ...(open.length ? [`等 ${open.join('、')} 完成`] : [])].join('；') || undefined;
}
export const startable = (status: string, reason?: string) => status === 'ready' && !reason;
function readyState({ workflow, waitsOnOwner, closed, blockers, read, listed, unread }: NonNullable<CardStatusFacts['ready']>): CardState {
  if (!workflow && waitsOnOwner) return { status: 'awaiting_check', group: 'queue', reason: '已经做完，等你核对；核对通过后关工单' };
  if (!workflow) return { status: 'ready', group: 'queue', reason: '没有工作流，无法执行：需先在会话中审查一次' };
  if (closed) return { status: 'ready', group: 'queue', reason: closed };
  const held = waitingWords(blockers) ?? listed?.reason ?? (read ? undefined : unread ?? '正在读就绪队列');
  return { status: 'ready', group: 'queue', ...(held ? { reason: held } : {}) };
}
export function gatedReason(holder?: { who?: string; wi?: string }, state: 'held' | 'waiting' = 'held'): string {
  const who = holder?.who?.trim();
  if (!who) return state === 'held' ? '排队等机器：有独占检查在跑' : '排队等机器：有独占检查在排队';
  if (holder?.wi) {
    const slug = who.split(' ', 1)[0];
    return state === 'held' ? `排队等机器：${slug} 的检查正独占` : `排队等机器：${slug} 的检查也在排队等独占`;
  }
  return state === 'held' ? `排队等机器：${who} 正独占` : `排队等机器：${who} 也在排队等独占`;
}
export function deriveCardStatus(facts: CardStatusFacts): CardState | undefined {
  if (facts.manualState) return undefined;
  const run = facts.run;
  const local = run && !run.returnedToDraft && (run.claimed || facts.aiStatus === 'paused' || facts.aiStatus === 'parked');
  if (local && run) {
    if ((run.status === 'done' || run.status === 'fail') && run.claimed) {
      const reason = run.status === 'fail' ? (run.finishReason ?? run.failWhy ?? '运行失败') : run.finishReason;
      return { status: 'wrapping', group: 'running', ...(reason ? { reason } : {}) };
    }
    if (run.stuck) return { status: 'stuck', group: 'waiting' };
    if (facts.hasQuestion) return { status: 'awaiting_answer', group: 'waiting' };
    if (run.ownerPaused) return { status: 'paused', group: 'running' };
    if (run.unmappedReason || facts.aiStatus === 'parked') {
      return { status: 'parked', group: 'waiting', ...(run.unmappedReason ? { reason: run.unmappedReason } : {}) };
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
    if (run.status === 'active') {
      return {
        status: 'running', group: 'running',
        ...(run.gated ? { reason: run.gated } : {}), ...(run.quota ? { quota: run.quota } : {}),
      };
    }
  }
  const unstarted = facts.ready !== undefined || facts.aiStatus === 'draft'
    || facts.aiStatus === 'needs_owner' || facts.aiStatus === 'ready';
  if (facts.missingWorkflow && unstarted && !facts.submitted?.claimed) {
    const status = facts.aiStatus === 'needs_owner' ? 'awaiting_analysis'
      : facts.aiStatus === 'draft' ? 'draft' : 'ready';
    return { status, group: 'queue', reason: missingWorkflowReason };
  }
  if (facts.submitted?.failed) return { status: 'start_failed', group: 'queue', reason: facts.submitted.failed, retry: 'submit' };
  if (facts.submitted) return { status: 'queued', group: 'queue', ...(facts.submitted.reason ? { reason: facts.submitted.reason } : {}) };
  const talk = facts.bySession ? { reason: '在会话里直接做，说一声就开始' } : undefined;
  if (facts.ready) return talk ? { status: 'ready', group: 'queue', ...talk } : readyState(facts.ready);
  if (facts.aiStatus === 'needs_owner') return { status: 'awaiting_analysis', group: 'queue', ...talk };
  if (facts.aiStatus === 'ready' || facts.aiStatus === 'draft') return { status: facts.aiStatus, group: 'queue' };
  if (facts.aiStatus === 'parked' && !local) return { status: 'parked', group: 'waiting' };
  return undefined;
}
export function deriveWorkItemState(facts: CardStatusFacts): { status: WorkItemDisplayStatus; reason?: string } {
  const card = deriveCardStatus(facts);
  if (card) {
    const reason = card.reason ?? (card.status === 'queued' ? facts.submitted?.waiting ? '排队中' : '正在启动' : undefined);
    return { status: card.status, ...(reason ? { reason } : {}) };
  }
  if (facts.manualState === 'executing') return { status: 'running' };
  if (facts.manualState === 'paused') return { status: 'paused' };
  switch (facts.aiStatus) {
    case 'ready': case 'running': case 'paused': case 'parked': case 'wrapping': case 'done': case 'canceled': case 'failed':
      return { status: facts.aiStatus };
    default: return { status: 'draft' };
  }
}
