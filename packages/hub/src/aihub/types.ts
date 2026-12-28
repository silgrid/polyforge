import { api, go, type GoType } from '@polyforge/contract/host';

export interface CreateWorkItemRequest {
  project?: string;
  goal?: string;
  content?: string | null;
  parent_id?: string | null;
  priority?: string;
  milestone?: string | null;
  labels?: string[] | null;
  attrs?: Record<string, unknown> | null;
  bundle_name?: string | null;
  repo_inventory?: unknown;
  after?: string[] | null;
  exclusive?: boolean;
  lane_pin?: api.LanePin | null;
  status?: string;
  source?: string;
  relations?: Relation[] | null;
  claims_followups?: string[] | null;
  idempotency_key?: string;
  open_max?: number;
}

export interface Relation {
  kind: string;
  from: string;
}
export const Relation: GoType<Relation> = go.struct('aihubclient.Relation', () => [
  go.field('kind', go.string),
  go.field('from', go.string),
]);
export const CreateWorkItemRequest: GoType<CreateWorkItemRequest> = go.struct('aihubclient.CreateWorkItemRequest', () => [
  go.field('project', go.string),
  go.field('goal', go.string),
  go.field('content', go.ptr(go.string), 'omitempty'),
  go.field('parent_id', go.ptr(go.string), 'omitempty'),
  go.field('priority', go.string, 'omitempty'),
  go.field('milestone', go.ptr(go.string), 'omitempty'),
  go.field('labels', go.slice(go.string), 'omitempty'),
  go.field('attrs', go.map(go.any), 'omitempty'),
  go.field('bundle_name', go.ptr(go.string), 'omitempty'),
  go.field('repo_inventory', go.raw, 'omitempty'),
  go.field('after', go.slice(go.string), 'omitempty'),
  go.field('exclusive', go.bool, 'omitempty'),
  go.field('lane_pin', go.ptr(api.LanePin), 'omitempty'),
  go.field('status', go.string, 'omitempty'),
  go.field('source', go.string, 'omitempty'),
  go.field('relations', go.slice(Relation), 'omitempty'),
  go.field('claims_followups', go.slice(go.string), 'omitempty'),
  go.field('idempotency_key', go.string, 'omitempty'),
  go.field('open_max', go.int, 'omitempty'),
]);

export interface WorkItemEvent {
  id?: number;
  created_at?: string;
  actor?: string;
  type?: string;
  payload?: unknown;
}
export const WorkItemEvent: GoType<WorkItemEvent> = go.struct('aihubclient.WorkItemEvent', () => [
  go.field('id', go.int),
  go.field('created_at', go.string),
  go.field('actor', go.string),
  go.field('type', go.string),
  go.field('payload', go.raw),
]);

export interface WorkItemFilter {
  project?: string;
  status?: string;
  bundle?: string;
  parent?: string;
  attrs?: string[] | null;
  limit?: number | bigint;
  after?: string;
  mine?: string;
  source?: string;
  milestone?: string;
}

export interface NoteFilter {
  project?: string;
  milestone?: string;
  state?: string;
  after?: string;
}

export interface FollowupFilter {
  state?: string;
  area?: string;
  source?: string;
  after?: string;
  limit?: number;
}

export interface FleetLiveQuery {
  project?: string;
  mine?: string;
  machine?: string;
}

export interface LeaseJournalEntry {
  request_id?: string;
  kind?: string;
  key?: string;
  work_item?: string;
  cycle?: string;
}
export const LeaseJournalEntry: GoType<LeaseJournalEntry> = go.struct('aihubclient.LeaseJournalEntry', () => [
  go.field('request_id', go.string),
  go.field('kind', go.string),
  go.field('key', go.string),
  go.field('work_item', go.string),
  go.field('cycle', go.string),
]);

export interface MemorySearch {
  project: string;
  q?: string;
  type?: string;
  tags?: string[];
  limit?: number;
  match?: string;
  sort?: string;
  after?: string;
  writerKind?: string;
}
