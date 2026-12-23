export type CardGroupValue = 'waiting' | 'running' | 'queued';
export type CardStatusValue = 'awaiting_answer' | 'awaiting_analysis' | 'parked' | 'running' | 'analyzing' | 'awaiting_acceptance' | 'wrapping' | 'paused' | 'queued';
export type WorkItemDisplayStatus = CardStatusValue | 'draft' | 'awaiting_release' | 'ready' | 'done' | 'canceled' | 'failed';
export const cardGroups = [
  { value: 'waiting', label: '等你处理' }, { value: 'running', label: '运行中' }, { value: 'queued', label: '排队中' },
] as const satisfies readonly { value: CardGroupValue; label: string }[];
export const cardStatuses = [
  { value: 'awaiting_answer', label: '等你回答', group: 'waiting' }, { value: 'awaiting_analysis', label: '等确认分析', group: 'waiting' },
  { value: 'parked', label: '出错搁置', group: 'waiting' }, { value: 'running', label: '运行中', group: 'running' },
  { value: 'analyzing', label: '分析中', group: 'running' }, { value: 'awaiting_acceptance', label: '等管家验收', group: 'running' },
  { value: 'wrapping', label: '收尾中', group: 'running' }, { value: 'paused', label: '已暂停', group: 'running' },
  { value: 'queued', label: '排队中', group: 'queued' },
] as const satisfies readonly { value: CardStatusValue; label: string; group: CardGroupValue }[];
export const workItemDisplayStatuses = [
  ...cardStatuses.map(row => ({ value: row.value, label: row.label })),
  { value: 'ready', label: '就绪' }, { value: 'awaiting_release', label: '等确认发布' }, { value: 'draft', label: '草稿' },
  { value: 'done', label: '已完成' }, { value: 'canceled', label: '已取消' }, { value: 'failed', label: '失败' },
] as const satisfies readonly { value: WorkItemDisplayStatus; label: string }[];
/** The AIHub statuses each display filter reads before the host filters the page by display status. */
export const displayStatusReads: Readonly<Record<WorkItemDisplayStatus, readonly string[]>> = {
  awaiting_answer: ['running', 'paused', 'wrapping'], paused: ['running', 'paused', 'wrapping'], awaiting_acceptance: ['running', 'wrapping'],
  running: ['running', 'wrapping'], analyzing: ['needs_owner', 'draft'], awaiting_analysis: ['needs_owner'], awaiting_release: ['needs_owner'],
  queued: ['ready'], ready: ['ready'], parked: ['parked', 'running', 'paused'], wrapping: ['wrapping'], draft: ['draft'],
  done: ['done'], canceled: ['canceled'], failed: ['failed'],
};
/** Facts the host knows about one ticket; absent fields mean the host has no such record. */
export type LocalRunFacts = {
  wi: string; project: string; slug?: string;
  status: 'active' | 'needs_owner' | 'done' | 'fail';
  awaiting: 'butler' | 'session' | 'tool' | 'owner' | 'acceptance' | null;
  returnedToDraft: boolean; claimed: boolean; ownerPaused: boolean;
  parkWhy?: string; unmappedReason?: string; failWhy?: string; reworkWhy?: string; finishReason?: string; step?: string;
};
export type LocalManualFacts = { wi: string; project: string; slug?: string; state: string };
export type LocalSubmittedFacts = { wi: string; project: string; slug?: string; waiting: boolean };
/** What one Cell reports to the work-item service for state derivation. */
export type LocalCardFacts = {
  runs: LocalRunFacts[]; manual: LocalManualFacts[]; submitted: LocalSubmittedFacts[];
  questions: string[]; analysisRunning: string[];
};
export const emptyLocalCardFacts = (): LocalCardFacts => ({ runs: [], manual: [], submitted: [], questions: [], analysisRunning: [] });
export type CardStatusFacts = {
  aiStatus?: string; versionTicket?: boolean; hasWorkflow?: boolean; analysisRunning?: boolean; submitted?: boolean;
  hasQuestion?: boolean; manualState?: 'executing' | 'paused';
  run?: Omit<LocalRunFacts, 'wi' | 'project' | 'slug' | 'step'>;
};
export type CardState = { status: CardStatusValue; group: CardGroupValue; reason?: string };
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
    if (facts.hasQuestion) return { status: 'awaiting_answer', group: 'waiting' };
    if (run.ownerPaused) return { status: 'paused', group: 'running' };
    const park = run.parkWhy && /^(engine|env): /.test(run.parkWhy) ? run.parkWhy : undefined;
    if (park || run.unmappedReason || facts.aiStatus === 'parked') {
      const reason = park ?? run.unmappedReason;
      return { status: 'parked', group: 'waiting', ...(reason ? { reason } : {}) };
    }
    if (run.awaiting === 'acceptance') return { status: 'awaiting_acceptance', group: 'running' };
    if (run.status === 'needs_owner') {
      return { status: 'awaiting_answer', group: 'waiting', ...(run.reworkWhy ? { reason: `返工次数已用完：${run.reworkWhy}` } : {}) };
    }
    if (run.status === 'active') return { status: 'running', group: 'running' };
  }
  if (facts.manualState === 'executing') return { status: 'running', group: 'running' };
  if (facts.manualState === 'paused') return { status: 'paused', group: 'running' };
  if (facts.submitted) return { status: 'queued', group: 'queued' };
  if (facts.analysisRunning) return { status: 'analyzing', group: 'running' };
  if (facts.aiStatus === 'needs_owner' && facts.hasWorkflow && !facts.versionTicket) return { status: 'awaiting_analysis', group: 'waiting' };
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
    case 'needs_owner': return facts.versionTicket ? 'awaiting_release' : 'awaiting_analysis';
    case 'ready': case 'running': case 'paused': case 'parked': case 'wrapping': case 'done': case 'canceled': case 'failed':
      return facts.aiStatus;
    default: return 'draft';
  }
}
