import {
  workedBySession,
  type Blocker, type CardStatusFacts, type LocalCardFacts,
} from '@polyforge/contract';
import { wistatus } from '@polyforge/contract/host';
import { noWorkspace } from './verbs/submit/ops.ts';

type CardItem = {
  id: string;
  status: string;
  project: string;
  version?: string;
  bundle_name?: string;
  waitsOnOwner?: boolean;
  blockers?: readonly Blocker[];
};

export async function readLaneNames(
  reader?: () => Promise<ReadonlySet<string> | null> | ReadonlySet<string> | null,
): Promise<ReadonlySet<string> | null> {
  if (!reader) return null;
  try {
    return await reader();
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
  const missingWorkflow = Boolean(
    lanes && item.bundle_name && !workedBySession(item.bundle_name) && !lanes.has(item.bundle_name),
  );
  return {
    aiStatus: item.status,
    versionTicket: Boolean(item.version),
    bySession: workedBySession(item.bundle_name),
    ...(missingWorkflow ? { missingWorkflow: true } : {}),
    submitted,
    ...(ready ? { ready } : {}),
    hasQuestion: facts.questions.includes(item.id),
    ...(manual ? { manualState: manual.state === 'paused' ? 'paused' as const : 'executing' as const } : {}),
    ...(runFacts ? { run: runFacts } : {}),
  };
}
