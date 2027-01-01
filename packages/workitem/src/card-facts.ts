import {
  hostLaneNames, isMissingHostLane, workedBySession,
  type Blocker, type CardStatusFacts, type LaneEntry, type LocalCardFacts,
} from '@polyforge/contract';
import { wistatus } from '@polyforge/contract/host';
import { noWorkspace } from './verbs/submit/ops.ts';

export type LaneSummary = Pick<LaneEntry, 'name' | 'source'>;

type CardItem = {
  id: string;
  status: string;
  project: string;
  bundle_name?: string;
  lanePinned?: boolean;
  waitsOnOwner?: boolean;
  blockers?: readonly Blocker[];
};

export async function readHostLaneNames(
  reader?: () => Promise<readonly LaneSummary[]> | readonly LaneSummary[],
): Promise<ReadonlySet<string> | null> {
  if (!reader) return null;
  try {
    return hostLaneNames(await reader());
  } catch {
    return null;
  }
}

export function cardFactsFor(
  item: CardItem,
  facts: LocalCardFacts,
  lanes?: ReadonlySet<string> | null,
): CardStatusFacts {
  const same = (row: { wi: string; project: string }) => row.wi === item.id && row.project === item.project;
  const run = facts.runs.find(same);
  const manual = facts.manual.find(same);
  const submitted = facts.submitted.find(same);
  const queue = facts.queues?.find(entry => entry.project === item.project);
  const listed = queue?.tickets?.find(row => row.wi === item.id);
  const closed = facts.queues && !queue ? noWorkspace : queue?.closed;
  const ready = item.status === wistatus.StatusReady ? {
    workflow: Boolean(item.bundle_name),
    ...(item.waitsOnOwner ? { waitsOnOwner: true } : {}),
    blockers: item.blockers ?? [],
    read: Boolean(queue?.tickets),
    ...(closed ? { closed } : {}),
    ...(queue?.unread ? { unread: queue.unread } : {}),
    ...(listed ? { listed } : {}),
  } : undefined;
  const runFacts = run && {
    status: run.status,
    awaiting: run.awaiting,
    returnedToDraft: run.returnedToDraft,
    claimed: run.claimed,
    ownerPaused: run.ownerPaused,
    ...(run.stuck ? { stuck: true } : {}),
    ...(run.unmappedReason ? { unmappedReason: run.unmappedReason } : {}),
    ...(run.failWhy ? { failWhy: run.failWhy } : {}),
    ...(run.reworkWhy ? { reworkWhy: run.reworkWhy } : {}),
    ...(run.finishReason ? { finishReason: run.finishReason } : {}),
    ...(run.gated ? { gated: true } : {}),
    ...(run.quota ? { quota: run.quota } : {}),
    ...(run.butler ? { butler: run.butler } : {}),
  };
  const reclaim = Boolean(
    item.lanePinned || run || submitted?.claimed || facts.frozenLanes?.includes(item.id),
  );
  const missingWorkflow = !reclaim && isMissingHostLane(item.bundle_name, lanes);
  return {
    aiStatus: item.status,
    bySession: workedBySession(item.bundle_name),
    ...(missingWorkflow ? { missingWorkflow: true } : {}),
    submitted,
    ...(ready ? { ready } : {}),
    hasQuestion: facts.questions.includes(item.id),
    ...(manual ? { manualState: manual.state === 'paused' ? 'paused' as const : 'executing' as const } : {}),
    ...(runFacts ? { run: runFacts } : {}),
  };
}
