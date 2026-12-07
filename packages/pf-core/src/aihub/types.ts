// types.ts — the AIHub client's own wire and journal types (polyforge#286
// dev.29 B3; Go: internal/polyforge/aihubclient): the ones common/api does
// not carry, with Go type descriptors (field order and omitempty as Go
// declares them). The request bodies the client shares with AIHub are
// @polyforge/pf-core/contract's api types.

import { api, go, type GoType } from '../contract/index.ts';

/** The work-item create body. */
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
  /** passed through as given (a GoRawJSON or any JSON value); AIHub refuses what it does not accept */
  repo_inventory?: unknown;
  /** the work items (id or slug) this one runs after: one `blocks` edge each, or the create is refused */
  after?: string[] | null;
  /** needs bundle_name: refuse the create while another of the project's work items on the bundle is unfinished */
  exclusive?: boolean;
  /** the pinned lane (polyforge#286 dev.31): its name is bundle_name; a public pin must be the project's current install */
  lane_pin?: api.LanePin | null;
  /** the status filed: absent (draft) or ready, which AIHub takes only from a schedule's create */
  status?: string;
  /** the station's stamp (human, ai, schedule:<name>); AIHub reads it only off a create the station's machine key signed */
  source?: string;
  /** the create-time edges {kind, from}: the new work item is the second side */
  relations?: Relation[] | null;
  /** follow-ups of the project the new work item claims in the same transaction; one not unclaimed refuses the create */
  claims_followups?: string[] | null;
  /** files the work item once per (project, key): a later create with the key answers the earlier work item */
  idempotency_key?: string;
  /** a schedule's create only: refused OPEN_LIMIT, after the key's replay check, while this many of its source's work items are open */
  open_max?: number;
  /** a machine-signed create only: makes each call's signed bytes distinct, so a retry with the same body (the same key) is never refused as a replay; AIHub ignores its value */
  nonce?: string;
  /** the new work item is the follow-up of a disagreement with this run note (needs a follows_up relation to its work item) */
  resolves_note?: api.RunNoteDisagree | null;
}

/** One create-time edge: kind and the work item (id or slug) it points at. */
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
  go.field('nonce', go.string, 'omitempty'),
  go.field('resolves_note', go.ptr(api.RunNoteDisagree), 'omitempty'),
]);

/** One entry of a work item's event history (`?include=events`). */
export interface WorkItemEvent {
  id?: number | bigint;
  created_at?: string;
  actor?: string;
  type?: string;
  payload?: unknown;
}
export const WorkItemEvent: GoType<WorkItemEvent> = go.struct('aihubclient.WorkItemEvent', () => [
  go.field('id', go.int),
  go.field('created_at', go.string),
  go.field('actor', go.string, 'omitempty'),
  go.field('type', go.string),
  go.field('payload', go.raw),
]);

/**
 * A work-item list query (Go's WorkItemFilter): empty fields are left off,
 * attrs (`<path>:<value>`, repeatable) keep their order, limit ≤ 0 is the
 * server's default cap, after is a previous page's next_cursor.
 */
export interface WorkItemFilter {
  project?: string;
  status?: string;
  bundle?: string;
  parent?: string;
  attrs?: string[] | null;
  limit?: number;
  after?: string;
  /**
   * the caller's own work items (polyforge#286 dev.31): reported, assigned,
   * ran or any. The answer echoes it in its "mine" field; an AIHub before
   * it ignores the parameter and echoes nothing — the caller refuses then.
   */
  mine?: string;
  /** who filed them: human, ai, schedule, or schedule:<name> (an AIHub before sources ignores it) */
  source?: string;
}

/**
 * A GET /api/v1/notes query: empty fields are left off. state is '' (every
 * note), 'unresolved' or one note state; related keeps the notes the caller
 * may conclude; after is a previous page's next_cursor.
 */
export interface NoteFilter {
  project?: string;
  milestone?: string;
  state?: string;
  related?: boolean;
  after?: string;
}

/**
 * A GET /api/v1/fleet/live query (polyforge#286 dev.31): empty fields are
 * left off. project narrows the jobs to one project (name or id), mine to
 * the caller's own (as WorkItemFilter.mine, echoed alike), machine to one
 * machine id.
 */
/** The follow-up ledger list's filters ("" = any; state "" or "all" = every state). */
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

/** One lease acquisition cycle the station owns; the grant token is deliberately absent. */
export interface LeaseJournalEntry {
  request_id?: string;
  kind?: string;
  key?: string;
  work_item?: string;
  /** the caller's non-secret cycle identifier */
  cycle?: string;
}
export const LeaseJournalEntry: GoType<LeaseJournalEntry> = go.struct('aihubclient.LeaseJournalEntry', () => [
  go.field('request_id', go.string),
  go.field('kind', go.string),
  go.field('key', go.string),
  go.field('work_item', go.string),
  go.field('cycle', go.string, 'omitempty'),
]);

/** A memory search (Go's SearchMemories parameters; empty ones are left off). */
export interface MemorySearch {
  project: string;
  /** a keyword search when non-empty, browse mode when empty */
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
