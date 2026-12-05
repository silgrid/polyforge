// protocol.ts — @polyforge/pf-core/contract's `protocol`: the wire types the runtime, the observer and the watch face
// speak (each an interface and its Go type descriptor in the Go pf's field order and tag options; each field's
// trailing comment names the dev.28 Go field and type), plus the common/protocol string constants (polyforge#286
// dev.29 CDEDUP: one copy for D1d's runtime/core and D3d's observe; Go: internal/common/protocol/protocol.go:61-106,
// pinned by conformance/tables/cdedup-protocol-consts.json, frozen from conformance/go/cdedupxval, deleted with the
// Go pf; test/contract-protocol-consts.test.ts). Hand-maintained since dev.30 (polyforge#286 ROUTES): the TS
// station and pf are its only implementation; the types were generated from the dev.28 Go pf's schema export until
// then.

import { go, type GoType } from './gotype.ts';
import * as api from './api.ts';

/** protocol.ContextUsage */
export interface ContextUsage {
  tokens?: number | null; // Tokens *int64
  window?: number | null; // Window *int64
  percent?: number | null; // Percent *float64
  model?: string; // Model string
  as_of?: string; // AsOf string
}
export const ContextUsage: GoType<ContextUsage> = go.struct("protocol.ContextUsage", () => [
  go.field("tokens", go.ptr(go.int), 'omitempty'),
  go.field("window", go.ptr(go.int), 'omitempty'),
  go.field("percent", go.ptr(go.float64), 'omitempty'),
  go.field("model", go.string, 'omitempty'),
  go.field("as_of", go.string, 'omitempty'),
]);

/** protocol.Decision */
export interface Decision {
  id: number; // ID int64
  at: string; // At string
  kind: string; // Kind string
  profile?: string; // Profile string
  wi?: string; // WI string
  slug?: string; // Slug string
  task_id?: string; // TaskID string
  class: string; // Class string
  source: string; // Source string
  phrase: string; // Phrase string
  question_id?: string; // QuestionID string
  repo?: string; // Repo string
  text?: string; // Text string
  attention: boolean; // Attention bool
  resolved: boolean; // Resolved bool
  dismissed: boolean; // Dismissed bool
  replied: boolean; // Replied bool
  replied_at?: string; // RepliedAt string
}
export const Decision: GoType<Decision> = go.struct("protocol.Decision", () => [
  go.field("id", go.int),
  go.field("at", go.string),
  go.field("kind", go.string),
  go.field("profile", go.string, 'omitempty'),
  go.field("wi", go.string, 'omitempty'),
  go.field("slug", go.string, 'omitempty'),
  go.field("task_id", go.string, 'omitempty'),
  go.field("class", go.string),
  go.field("source", go.string),
  go.field("phrase", go.string),
  go.field("question_id", go.string, 'omitempty'),
  go.field("repo", go.string, 'omitempty'),
  go.field("text", go.string, 'omitempty'),
  go.field("attention", go.bool),
  go.field("resolved", go.bool),
  go.field("dismissed", go.bool),
  go.field("replied", go.bool),
  go.field("replied_at", go.string, 'omitempty'),
]);

/** protocol.DecisionDismiss */
export interface DecisionDismiss {
  ids?: number[] | null; // IDs []int64
  all?: boolean; // All bool
}
export const DecisionDismiss: GoType<DecisionDismiss> = go.struct("protocol.DecisionDismiss", () => [
  go.field("ids", go.slice(go.int), 'omitempty'),
  go.field("all", go.bool, 'omitempty'),
]);

/** protocol.DecisionDismissAnswer */
export interface DecisionDismissAnswer {
  dismissed: number; // Dismissed int
}
export const DecisionDismissAnswer: GoType<DecisionDismissAnswer> = go.struct("protocol.DecisionDismissAnswer", () => [
  go.field("dismissed", go.int),
]);

/** protocol.DecisionFeed */
export interface DecisionFeed {
  decisions: Decision[] | null; // Decisions []protocol.Decision
  attention: number; // Attention int
}
export const DecisionFeed: GoType<DecisionFeed> = go.struct("protocol.DecisionFeed", () => [
  go.field("decisions", go.slice(Decision)),
  go.field("attention", go.int),
]);

/** protocol.EventEntry */
export interface EventEntry {
  at: string; // At string
  kind: string; // Kind string
  work_item?: string; // WI string
  body?: unknown; // Body json.RawMessage
  seq?: number; // Seq int64
}
export const EventEntry: GoType<EventEntry> = go.struct("protocol.EventEntry", () => [
  go.field("at", go.string),
  go.field("kind", go.string),
  go.field("work_item", go.string, 'omitempty'),
  go.field("body", go.raw, 'omitempty'),
  go.field("seq", go.int, 'omitempty'),
]);

/** protocol.OBMsg */
export interface OBMsg {
  kind: string; // Kind protocol.OBMsgKind
  spawn_n: number; // SpawnN int
  work_item: string; // WorkItem string
  reason: string; // Reason string
  detail?: string; // Detail string
  session_fp?: string; // SessionFP string
}
export const OBMsg: GoType<OBMsg> = go.struct("protocol.OBMsg", () => [
  go.field("kind", go.string),
  go.field("spawn_n", go.int),
  go.field("work_item", go.string),
  go.field("reason", go.string),
  go.field("detail", go.string, 'omitempty'),
  go.field("session_fp", go.string, 'omitempty'),
]);

/** protocol.Origin */
export interface Origin {
  kind: string; // Kind string
  owner?: string; // Owner string
}
export const Origin: GoType<Origin> = go.struct("protocol.Origin", () => [
  go.field("kind", go.string),
  go.field("owner", go.string, 'omitempty'),
]);

/** protocol.OverrideParam */
export interface OverrideParam {
  name: string; // Name string
  value: string; // Value string
}
export const OverrideParam: GoType<OverrideParam> = go.struct("protocol.OverrideParam", () => [
  go.field("name", go.string),
  go.field("value", go.string),
]);

/** protocol.OverrideParamView */
export interface OverrideParamView {
  name: string; // Name string
  value: string; // Value string
  by?: string; // By string
  at?: string; // At string
}
export const OverrideParamView: GoType<OverrideParamView> = go.struct("protocol.OverrideParamView", () => [
  go.field("name", go.string),
  go.field("value", go.string),
  go.field("by", go.string, 'omitempty'),
  go.field("at", go.string, 'omitempty'),
]);

/** protocol.OverrideStepView */
export interface OverrideStepView {
  id: string; // ID string
  status?: string; // Status string
  skippable: boolean; // Skippable bool
  models?: string[] | null; // Models []string
  models_by?: string; // ModelsBy string
  models_at?: string; // ModelsAt string
  tier?: string; // Tier string
  tier_by?: string; // TierBy string
  tier_at?: string; // TierAt string
  tier_fallback?: string; // TierFallback string
  skip?: boolean | null; // Skip *bool
  skip_by?: string; // SkipBy string
  skip_at?: string; // SkipAt string
  params?: OverrideParamView[] | null; // Params []protocol.OverrideParamView
  pending?: boolean; // Pending bool
  effective?: string[] | null; // Effective []string
  source?: string; // Source string
  can_override_models: boolean; // CanOverrideModels bool
  model_override_reason?: string; // ModelOverrideReason string
  model_effect_scope?: string; // ModelEffectScope string
}
export const OverrideStepView: GoType<OverrideStepView> = go.struct("protocol.OverrideStepView", () => [
  go.field("id", go.string),
  go.field("status", go.string, 'omitempty'),
  go.field("skippable", go.bool),
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("models_by", go.string, 'omitempty'),
  go.field("models_at", go.string, 'omitempty'),
  go.field("tier", go.string, 'omitempty'),
  go.field("tier_by", go.string, 'omitempty'),
  go.field("tier_at", go.string, 'omitempty'),
  go.field("tier_fallback", go.string, 'omitempty'),
  go.field("skip", go.ptr(go.bool), 'omitempty'),
  go.field("skip_by", go.string, 'omitempty'),
  go.field("skip_at", go.string, 'omitempty'),
  go.field("params", go.slice(OverrideParamView), 'omitempty'),
  go.field("pending", go.bool, 'omitempty'),
  go.field("effective", go.slice(go.string), 'omitempty'),
  go.field("source", go.string, 'omitempty'),
  go.field("can_override_models", go.bool),
  go.field("model_override_reason", go.string, 'omitempty'),
  go.field("model_effect_scope", go.string, 'omitempty'),
]);

/** protocol.OverrideView */
export interface OverrideView {
  work_item: string; // WorkItem string
  posture: string; // Posture string
  steps: OverrideStepView[] | null; // Steps []protocol.OverrideStepView
}
export const OverrideView: GoType<OverrideView> = go.struct("protocol.OverrideView", () => [
  go.field("work_item", go.string),
  go.field("posture", go.string),
  go.field("steps", go.slice(OverrideStepView)),
]);

/** protocol.OverrideWriteRequest */
export interface OverrideWriteRequest {
  step: string; // Step string
  operator?: string; // Operator string
  models?: string[] | null; // Models []string
  clear_models?: boolean; // ClearModels bool
  skip?: boolean | null; // Skip *bool
  param?: OverrideParam | null; // Param *protocol.OverrideParam
  clear_param?: string; // ClearParam string
  tier?: string; // Tier string
  clear_tier?: boolean; // ClearTier bool
}
export const OverrideWriteRequest: GoType<OverrideWriteRequest> = go.struct("protocol.OverrideWriteRequest", () => [
  go.field("step", go.string),
  go.field("operator", go.string, 'omitempty'),
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("clear_models", go.bool, 'omitempty'),
  go.field("skip", go.ptr(go.bool), 'omitempty'),
  go.field("param", go.ptr(OverrideParam), 'omitempty'),
  go.field("clear_param", go.string, 'omitempty'),
  go.field("tier", go.string, 'omitempty'),
  go.field("clear_tier", go.bool, 'omitempty'),
]);

/** protocol.OverrideWriteResult */
export interface OverrideWriteResult {
  work_item: string; // WorkItem string
  changed: boolean; // Changed bool
  posture: string; // Posture string
  published: boolean; // Published bool
  note?: string; // Note string
  step: OverrideStepView; // Step protocol.OverrideStepView
}
export const OverrideWriteResult: GoType<OverrideWriteResult> = go.struct("protocol.OverrideWriteResult", () => [
  go.field("work_item", go.string),
  go.field("changed", go.bool),
  go.field("posture", go.string),
  go.field("published", go.bool),
  go.field("note", go.string, 'omitempty'),
  go.field("step", OverrideStepView),
]);

/** protocol.OwnerMessageAck */
export interface OwnerMessageAck {
  status: string; // Status string
  at: string; // At string
  kind: string; // Kind string
  ask_at?: string; // AskAt string
  step: string; // Step string
  spawn_n: number; // SpawnN int64
  delivered: boolean; // Delivered bool
  disposition?: string; // Disposition string
  note?: string; // Note string
  park?: string; // Park string
  wake?: string; // Wake string
}
export const OwnerMessageAck: GoType<OwnerMessageAck> = go.struct("protocol.OwnerMessageAck", () => [
  go.field("status", go.string),
  go.field("at", go.string),
  go.field("kind", go.string),
  go.field("ask_at", go.string, 'omitempty'),
  go.field("step", go.string),
  go.field("spawn_n", go.int),
  go.field("delivered", go.bool),
  go.field("disposition", go.string, 'omitempty'),
  go.field("note", go.string, 'omitempty'),
  go.field("park", go.string, 'omitempty'),
  go.field("wake", go.string, 'omitempty'),
]);

/** protocol.ParamFinalView */
export interface ParamFinalView {
  name: string; // Name string
  value: string; // Value string
  source: string; // Source string
}
export const ParamFinalView: GoType<ParamFinalView> = go.struct("protocol.ParamFinalView", () => [
  go.field("name", go.string),
  go.field("value", go.string),
  go.field("source", go.string),
]);

/** protocol.ParamsStepView */
export interface ParamsStepView {
  id: string; // ID string
  status?: string; // Status string
  params: ParamFinalView[] | null; // Params []protocol.ParamFinalView
}
export const ParamsStepView: GoType<ParamsStepView> = go.struct("protocol.ParamsStepView", () => [
  go.field("id", go.string),
  go.field("status", go.string, 'omitempty'),
  go.field("params", go.slice(ParamFinalView)),
]);

/** protocol.ParamsView */
export interface ParamsView {
  work_item: string; // WorkItem string
  posture: string; // Posture string
  steps: ParamsStepView[] | null; // Steps []protocol.ParamsStepView
}
export const ParamsView: GoType<ParamsView> = go.struct("protocol.ParamsView", () => [
  go.field("work_item", go.string),
  go.field("posture", go.string),
  go.field("steps", go.slice(ParamsStepView)),
]);

/** protocol.RTMsg */
export interface RTMsg {
  kind: string; // Kind protocol.RTMsgKind
  spawn_n: number; // SpawnN int
  work_item: string; // WorkItem string
  agent_pid?: number; // AgentPID int
  reason?: string; // Reason string
  detail?: string; // Detail string
  unconfirmed?: boolean; // Unconfirmed bool
  session_id?: string; // SessionID string
}
export const RTMsg: GoType<RTMsg> = go.struct("protocol.RTMsg", () => [
  go.field("kind", go.string),
  go.field("spawn_n", go.int),
  go.field("work_item", go.string),
  go.field("agent_pid", go.int, 'omitempty'),
  go.field("reason", go.string, 'omitempty'),
  go.field("detail", go.string, 'omitempty'),
  go.field("unconfirmed", go.bool, 'omitempty'),
  go.field("session_id", go.string, 'omitempty'),
]);

/** protocol.TranscriptAnswer */
export interface TranscriptAnswer {
  work_item: string; // WorkItem string
  slug?: string; // Slug string
  dispatches: TranscriptDispatch[] | null; // Dispatches []protocol.TranscriptDispatch
  selection: TranscriptSelection; // Selection protocol.TranscriptSelection
  entries: TranscriptEntry[] | null; // Entries []protocol.TranscriptEntry
  total: number; // Total int64
  after: number; // After int64
  next_after: number; // NextAfter int64
  more: boolean; // More bool
}
export const TranscriptAnswer: GoType<TranscriptAnswer> = go.struct("protocol.TranscriptAnswer", () => [
  go.field("work_item", go.string),
  go.field("slug", go.string, 'omitempty'),
  go.field("dispatches", go.slice(TranscriptDispatch)),
  go.field("selection", TranscriptSelection),
  go.field("entries", go.slice(TranscriptEntry)),
  go.field("total", go.int),
  go.field("after", go.int),
  go.field("next_after", go.int),
  go.field("more", go.bool),
]);

/** protocol.TranscriptDispatch */
export interface TranscriptDispatch {
  spawn: number; // Spawn int64
  step: string; // Step string
  round?: number; // Round int64
  harness: string; // Harness string
  resume?: boolean; // Resume bool
  started_at?: string; // StartedAt string
  running?: boolean; // Running bool
  missing?: boolean; // Missing bool
}
export const TranscriptDispatch: GoType<TranscriptDispatch> = go.struct("protocol.TranscriptDispatch", () => [
  go.field("spawn", go.int),
  go.field("step", go.string),
  go.field("round", go.int, 'omitempty'),
  go.field("harness", go.string),
  go.field("resume", go.bool, 'omitempty'),
  go.field("started_at", go.string, 'omitempty'),
  go.field("running", go.bool, 'omitempty'),
  go.field("missing", go.bool, 'omitempty'),
]);

/** protocol.TranscriptEntry */
export interface TranscriptEntry {
  seq: number; // Seq int64
  spawn: number; // Spawn int64
  at?: string; // At string
  role: string; // Role string
  kind: string; // Kind string
  text?: string; // Text string
  tool?: string; // Tool string
  tool_call_id?: string; // ToolCallID string
  input?: string; // Input string
  is_error?: boolean; // IsError bool
  truncated?: boolean; // Truncated bool
  full_chars?: number; // FullChars int
}
export const TranscriptEntry: GoType<TranscriptEntry> = go.struct("protocol.TranscriptEntry", () => [
  go.field("seq", go.int),
  go.field("spawn", go.int),
  go.field("at", go.string, 'omitempty'),
  go.field("role", go.string),
  go.field("kind", go.string),
  go.field("text", go.string, 'omitempty'),
  go.field("tool", go.string, 'omitempty'),
  go.field("tool_call_id", go.string, 'omitempty'),
  go.field("input", go.string, 'omitempty'),
  go.field("is_error", go.bool, 'omitempty'),
  go.field("truncated", go.bool, 'omitempty'),
  go.field("full_chars", go.int, 'omitempty'),
]);

/** protocol.TranscriptSelection */
export interface TranscriptSelection {
  step?: string; // Step string
  round?: number; // Round int64
  spawn?: number; // Spawn int64
  spawns: number[] | null; // Spawns []int64
}
export const TranscriptSelection: GoType<TranscriptSelection> = go.struct("protocol.TranscriptSelection", () => [
  go.field("step", go.string, 'omitempty'),
  go.field("round", go.int, 'omitempty'),
  go.field("spawn", go.int, 'omitempty'),
  go.field("spawns", go.slice(go.int)),
]);

/** protocol.WatchBlocked */
export interface WatchBlocked {
  kind: string; // Kind string
  step?: string; // Step string
  reason: string; // Reason string
  required_action?: string; // RequiredAction string
  evidence?: string; // Evidence string
}
export const WatchBlocked: GoType<WatchBlocked> = go.struct("protocol.WatchBlocked", () => [
  go.field("kind", go.string),
  go.field("step", go.string, 'omitempty'),
  go.field("reason", go.string),
  go.field("required_action", go.string, 'omitempty'),
  go.field("evidence", go.string, 'omitempty'),
]);

/** protocol.WatchDeclaredStep */
export interface WatchDeclaredStep {
  id: string; // ID string
  on_fail: string | null; // OnFail *string
  skippable: boolean; // Skippable bool
}
export const WatchDeclaredStep: GoType<WatchDeclaredStep> = go.struct("protocol.WatchDeclaredStep", () => [
  go.field("id", go.string),
  go.field("on_fail", go.ptr(go.string)),
  go.field("skippable", go.bool),
]);

/** protocol.WatchExecution */
export interface WatchExecution {
  workflow_status: string; // WorkflowStatus string
  current_step: string; // CurrentStep string
  updated_at?: string; // UpdatedAt string
  steps?: Record<string, WatchStep> | null; // Steps map[string]protocol.WatchStep
  pending_question?: WatchPendingQuestion | null; // PendingQuestion *protocol.WatchPendingQuestion
  blocked?: WatchBlocked | null; // Blocked *protocol.WatchBlocked
  declared_steps?: WatchDeclaredStep[] | null; // DeclaredSteps []protocol.WatchDeclaredStep
  overrides?: Record<string, WatchOverride> | null; // Overrides map[string]protocol.WatchOverride
  rewinds?: WatchRewinds | null; // Rewinds *protocol.WatchRewinds
}
export const WatchExecution: GoType<WatchExecution> = go.struct("protocol.WatchExecution", () => [
  go.field("workflow_status", go.string),
  go.field("current_step", go.string),
  go.field("updated_at", go.string, 'omitempty'),
  go.field("steps", go.map(WatchStep), 'omitempty'),
  go.field("pending_question", go.ptr(WatchPendingQuestion), 'omitempty'),
  go.field("blocked", go.ptr(WatchBlocked), 'omitempty'),
  go.field("declared_steps", go.slice(WatchDeclaredStep), 'omitempty'),
  go.field("overrides", go.map(WatchOverride), 'omitempty'),
  go.field("rewinds", go.ptr(WatchRewinds), 'omitempty'),
]);

/** protocol.WatchJob */
export interface WatchJob {
  status: string; // Status string
  question_id?: string; // QuestionID string
  last_progress_ago_sec?: number | null; // LastProgressAgoSec *int64
  origin?: Origin | null; // Origin *protocol.Origin
}
export const WatchJob: GoType<WatchJob> = go.struct("protocol.WatchJob", () => [
  go.field("status", go.string),
  go.field("question_id", go.string, 'omitempty'),
  go.field("last_progress_ago_sec", go.ptr(go.int), 'omitempty'),
  go.field("origin", go.ptr(Origin), 'omitempty'),
]);

/** protocol.WatchOverride */
export interface WatchOverride {
  models?: string[] | null; // Models []string
  skip?: boolean | null; // Skip *bool
  pending?: boolean; // Pending bool
}
export const WatchOverride: GoType<WatchOverride> = go.struct("protocol.WatchOverride", () => [
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("skip", go.ptr(go.bool), 'omitempty'),
  go.field("pending", go.bool, 'omitempty'),
]);

/** protocol.WatchPendingQuestion */
export interface WatchPendingQuestion {
  id: string; // ID string
  step: string; // Step string
  question: string; // Question string
  asked_at?: string; // AskedAt string
}
export const WatchPendingQuestion: GoType<WatchPendingQuestion> = go.struct("protocol.WatchPendingQuestion", () => [
  go.field("id", go.string),
  go.field("step", go.string),
  go.field("question", go.string),
  go.field("asked_at", go.string, 'omitempty'),
]);

/** protocol.WatchProgress */
export interface WatchProgress {
  command?: string; // Command string
  command_age_sec?: number | null; // CommandAgeSec *int64
  recent_files?: string[] | null; // RecentFiles []string
  tool_calls?: number | null; // ToolCalls *int64
  wait_calls?: number | null; // WaitCalls *int64
  wait_seconds?: number | null; // WaitSeconds *int64
  context?: ContextUsage | null; // Context *protocol.ContextUsage
}
export const WatchProgress: GoType<WatchProgress> = go.struct("protocol.WatchProgress", () => [
  go.field("command", go.string, 'omitempty'),
  go.field("command_age_sec", go.ptr(go.int), 'omitempty'),
  go.field("recent_files", go.slice(go.string), 'omitempty'),
  go.field("tool_calls", go.ptr(go.int), 'omitempty'),
  go.field("wait_calls", go.ptr(go.int), 'omitempty'),
  go.field("wait_seconds", go.ptr(go.int), 'omitempty'),
  go.field("context", go.ptr(ContextUsage), 'omitempty'),
]);

/** protocol.WatchRewinds */
export interface WatchRewinds {
  agent: number; // Agent int64
  max_rewinds: number; // MaxRewinds int
  owner: number; // Owner int64
  uncounted: number; // Uncounted int64
  max_uncounted_rewinds: number; // MaxUncountedRewinds int
}
export const WatchRewinds: GoType<WatchRewinds> = go.struct("protocol.WatchRewinds", () => [
  go.field("agent", go.int),
  go.field("max_rewinds", go.int),
  go.field("owner", go.int),
  go.field("uncounted", go.int),
  go.field("max_uncounted_rewinds", go.int),
]);

/** protocol.WatchSnapshot */
export interface WatchSnapshot {
  work_item: string; // WorkItem string
  holder_machine?: string; // HolderMachine string
  slug?: string; // Slug string
  known: boolean; // Known bool
  queued?: boolean; // Queued bool
  job?: WatchJob | null; // Job *protocol.WatchJob
  execution?: WatchExecution | null; // Execution *protocol.WatchExecution
  hub_status?: string; // HubStatus string
  progress?: WatchProgress | null; // Progress *protocol.WatchProgress
  summary?: string | null; // Summary *string
  summary_error?: string | null; // SummaryError *string
  summary_age_sec?: number | null; // SummaryAgeSec *int64
  summary_capped?: boolean | null; // SummaryCapped *bool
  landing_lock?: api.LeaseProjection | null; // LeaseProjection *api.LeaseProjection
  lock_only?: boolean; // LockOnly bool
  progress_error?: string; // ProgressError string
  events: EventEntry[] | null; // Events []protocol.EventEntry
  last_seq: number; // LastSeq int64
}
export const WatchSnapshot: GoType<WatchSnapshot> = go.struct("protocol.WatchSnapshot", () => [
  go.field("work_item", go.string),
  go.field("holder_machine", go.string, 'omitempty'),
  go.field("slug", go.string, 'omitempty'),
  go.field("known", go.bool),
  go.field("queued", go.bool, 'omitempty'),
  go.field("job", go.ptr(WatchJob), 'omitempty'),
  go.field("execution", go.ptr(WatchExecution), 'omitempty'),
  go.field("hub_status", go.string, 'omitempty'),
  go.field("progress", go.ptr(WatchProgress), 'omitempty'),
  go.field("summary", go.ptr(go.string), 'omitempty'),
  go.field("summary_error", go.ptr(go.string), 'omitempty'),
  go.field("summary_age_sec", go.ptr(go.int), 'omitempty'),
  go.field("summary_capped", go.ptr(go.bool), 'omitempty'),
  go.field("landing_lock", go.ptr(api.LeaseProjection), 'omitempty'),
  go.field("lock_only", go.bool, 'omitempty'),
  go.field("progress_error", go.string, 'omitempty'),
  go.field("events", go.slice(EventEntry)),
  go.field("last_seq", go.int),
]);

/** protocol.WatchStep */
export interface WatchStep {
  status: string; // Status string
  started_at?: string; // StartedAt string
}
export const WatchStep: GoType<WatchStep> = go.struct("protocol.WatchStep", () => [
  go.field("status", go.string),
  go.field("started_at", go.string, 'omitempty'),
]);

/** protocol.WatchVerifyQueue */
export interface WatchVerifyQueue {
  position: number; // Position int
  reason: string; // Reason string
  since: string; // Since string
}
export const WatchVerifyQueue: GoType<WatchVerifyQueue> = go.struct("protocol.WatchVerifyQueue", () => [
  go.field("position", go.int),
  go.field("reason", go.string),
  go.field("since", go.string),
]);

/** RTMsgKind (protocol.go:61-63): the Runtime→Observe lifecycle kinds. */
export const RTStarted = 'wi_started';
export const RTRecovered = 'wi_recovered';
export const RTFinished = 'wi_finished';
/** OBMsgKind (protocol.go:69,74): the Observe→Runtime kinds. */
export const OBNeedsRecovery = 'wi_needs_recovery';
export const OBSuperseded = 'wi_superseded';
/** The recovery causes WINeedsRecovery carries (protocol.go:84,88). */
export const RecoverDeath = 'agent_death';
export const RecoverDriverStalled = 'driver_stalled';
/** The terminal close verdicts (protocol.go:93-95). */
export const FinishWrapped = 'wrapped';
export const FinishFailed = 'failed';
export const FinishBlocked = 'blocked';
/** The non-terminal observe releases (protocol.go:105-106). */
export const FinishPaused = 'paused';
export const FinishSuperseded = 'superseded';
