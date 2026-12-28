// The client's own wire types: field order and omitempty as the Go server declares them.

import { api, go, type GoType } from '../../../contract/index.ts';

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
  /** passed through as given; AIHub refuses what it does not accept */
  repo_inventory?: unknown;
  /** ids or slugs this one runs after: one `blocks` edge each, or the create is refused */
  after?: string[] | null;
  /** needs bundle_name: refuse the create while another of the project's work items on the bundle is unfinished */
  exclusive?: boolean;
  /** its name is bundle_name; a public pin must be the project's current install */
  lane_pin?: api.LanePin | null;
  /** absent (draft) or ready, which AIHub takes only from the butler's create */
  status?: string;
  /** human, ai or butler; AIHub reads it only off a create the station's machine key signed */
  source?: string;
  /** the new work item is each edge's second side */
  relations?: Relation[] | null;
  /** claimed in the same transaction; one that is not unclaimed refuses the create */
  claims_followups?: string[] | null;
  /** files the work item once per (project, key): a later create with the key answers the earlier work item */
  idempotency_key?: string;
  /**
   * the butler's create only: refused OPEN_LIMIT while this many of its source's work items are open; checked after the
   * key's replay
   */
  open_max?: number;
}

/** `from` is an id or slug. */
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

/**
 * Empty fields are left off. attrs are `<path>:<value>`, their order kept; limit ≤ 0 is the server's default cap; after
 * is a previous page's next_cursor.
 */
export interface WorkItemFilter {
  project?: string;
  status?: string;
  bundle?: string;
  parent?: string;
  attrs?: string[] | null;
  limit?: number | bigint;
  after?: string;
  /**
   * The caller's own: reported, assigned, ran or any. The answer echoes it; an AIHub that ignores the parameter echoes
   * nothing, and the caller then refuses.
   */
  mine?: string;
  /** human, ai, butler, schedule or schedule:<name> (older rows) */
  source?: string;
  milestone?: string;
}

/** state is '' (every note) or one note state; after is a previous page's next_cursor. */
export interface NoteFilter {
  project?: string;
  milestone?: string;
  state?: string;
  after?: string;
}

/** state "" or "all" = every state. */
export interface FollowupFilter {
  state?: string;
  area?: string;
  /** a work item (id or slug) that reported the items */
  source?: string;
  /** the previous page's next */
  after?: string;
  limit?: number;
}

export interface FleetLiveQuery {
  project?: string;
  mine?: string;
  machine?: string;
}

/** The grant token is deliberately absent. */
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

/** Empty parameters are left off. */
export interface MemorySearch {
  project: string;
  /** browse mode when empty */
  q?: string;
  type?: string;
  tags?: string[];
  limit?: number;
  /** "" (every token must match) or "any" */
  match?: string;
  /** browse paging: "updated" / "created" */
  sort?: string;
  /** browse paging: a previous page's next_cursor */
  after?: string;
  /** "session" / "step" */
  writerKind?: string;
}
