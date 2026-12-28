// The wire types the runtime, the observer and the watch face speak. A descriptor's field order and omitempty are what
// goes over the wire.

import { go, type GoType } from './gotype.ts';
import * as api from './api.ts';

export interface ContextUsage {
  tokens?: number | null;
  window?: number | null;
  percent?: number | null;
  model?: string;
  as_of?: string;
}
export const ContextUsage: GoType<ContextUsage> = go.struct("protocol.ContextUsage", () => [
  go.field("tokens", go.ptr(go.int), 'omitempty'),
  go.field("window", go.ptr(go.int), 'omitempty'),
  go.field("percent", go.ptr(go.float64), 'omitempty'),
  go.field("model", go.string, 'omitempty'),
  go.field("as_of", go.string, 'omitempty'),
]);

export interface Decision {
  id: number;
  at: string;
  kind: string;
  profile?: string;
  wi?: string;
  slug?: string;
  task_id?: string;
  class: string;
  source: string;
  phrase: string;
  question_id?: string;
  repo?: string;
  text?: string;
  attention: boolean;
  resolved: boolean;
  dismissed: boolean;
  replied: boolean;
  replied_at?: string;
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




export interface EventEntry {
  at: string;
  kind: string;
  work_item?: string;
  body?: unknown;
  seq?: number;
}
export const EventEntry: GoType<EventEntry> = go.struct("protocol.EventEntry", () => [
  go.field("at", go.string),
  go.field("kind", go.string),
  go.field("work_item", go.string, 'omitempty'),
  go.field("body", go.raw, 'omitempty'),
  go.field("seq", go.int, 'omitempty'),
]);


export interface Origin {
  kind: string;
  owner?: string;
}
export const Origin: GoType<Origin> = go.struct("protocol.Origin", () => [
  go.field("kind", go.string),
  go.field("owner", go.string, 'omitempty'),
]);

export interface OverrideParam {
  name: string;
  value: string;
}
export const OverrideParam: GoType<OverrideParam> = go.struct("protocol.OverrideParam", () => [
  go.field("name", go.string),
  go.field("value", go.string),
]);

export interface OverrideParamView {
  name: string;
  value: string;
  by?: string;
  at?: string;
}
export const OverrideParamView: GoType<OverrideParamView> = go.struct("protocol.OverrideParamView", () => [
  go.field("name", go.string),
  go.field("value", go.string),
  go.field("by", go.string, 'omitempty'),
  go.field("at", go.string, 'omitempty'),
]);

export interface OverrideStepView {
  id: string;
  status?: string;
  skippable: boolean;
  models?: string[] | null;
  models_by?: string;
  models_at?: string;
  skip?: boolean | null;
  skip_by?: string;
  skip_at?: string;
  params?: OverrideParamView[] | null;
  pending?: boolean;
  effective?: string[] | null;
  source?: string;
  can_override_models: boolean;
  model_override_reason?: string;
  model_effect_scope?: string;
}
export const OverrideStepView: GoType<OverrideStepView> = go.struct("protocol.OverrideStepView", () => [
  go.field("id", go.string),
  go.field("status", go.string, 'omitempty'),
  go.field("skippable", go.bool),
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("models_by", go.string, 'omitempty'),
  go.field("models_at", go.string, 'omitempty'),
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

export interface OverrideView {
  work_item: string;
  posture: string;
  steps: OverrideStepView[] | null;
}
export const OverrideView: GoType<OverrideView> = go.struct("protocol.OverrideView", () => [
  go.field("work_item", go.string),
  go.field("posture", go.string),
  go.field("steps", go.slice(OverrideStepView)),
]);

export interface OverrideWriteRequest {
  step: string;
  operator?: string;
  models?: string[] | null;
  clear_models?: boolean;
  skip?: boolean | null;
  param?: OverrideParam | null;
  clear_param?: string;
}
export const OverrideWriteRequest: GoType<OverrideWriteRequest> = go.struct("protocol.OverrideWriteRequest", () => [
  go.field("step", go.string),
  go.field("operator", go.string, 'omitempty'),
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("clear_models", go.bool, 'omitempty'),
  go.field("skip", go.ptr(go.bool), 'omitempty'),
  go.field("param", go.ptr(OverrideParam), 'omitempty'),
  go.field("clear_param", go.string, 'omitempty'),
]);

export interface OverrideWriteResult {
  work_item: string;
  changed: boolean;
  posture: string;
  published: boolean;
  note?: string;
  step: OverrideStepView;
}
export const OverrideWriteResult: GoType<OverrideWriteResult> = go.struct("protocol.OverrideWriteResult", () => [
  go.field("work_item", go.string),
  go.field("changed", go.bool),
  go.field("posture", go.string),
  go.field("published", go.bool),
  go.field("note", go.string, 'omitempty'),
  go.field("step", OverrideStepView),
]);

export interface OwnerMessageAck {
  status: string;
  at: string;
  kind: string;
  step: string;
  spawn_n: number;
  delivered: boolean;
  disposition?: string;
  note?: string;
  park?: string;
  wake?: string;
}
export const OwnerMessageAck: GoType<OwnerMessageAck> = go.struct("protocol.OwnerMessageAck", () => [
  go.field("status", go.string),
  go.field("at", go.string),
  go.field("kind", go.string),
  go.field("step", go.string),
  go.field("spawn_n", go.int),
  go.field("delivered", go.bool),
  go.field("disposition", go.string, 'omitempty'),
  go.field("note", go.string, 'omitempty'),
  go.field("park", go.string, 'omitempty'),
  go.field("wake", go.string, 'omitempty'),
]);

export interface ParamFinalView {
  name: string;
  value: string;
  source: string;
}
export const ParamFinalView: GoType<ParamFinalView> = go.struct("protocol.ParamFinalView", () => [
  go.field("name", go.string),
  go.field("value", go.string),
  go.field("source", go.string),
]);

export interface ParamsStepView {
  id: string;
  status?: string;
  params: ParamFinalView[] | null;
}
export const ParamsStepView: GoType<ParamsStepView> = go.struct("protocol.ParamsStepView", () => [
  go.field("id", go.string),
  go.field("status", go.string, 'omitempty'),
  go.field("params", go.slice(ParamFinalView)),
]);

export interface ParamsView {
  work_item: string;
  posture: string;
  steps: ParamsStepView[] | null;
}
export const ParamsView: GoType<ParamsView> = go.struct("protocol.ParamsView", () => [
  go.field("work_item", go.string),
  go.field("posture", go.string),
  go.field("steps", go.slice(ParamsStepView)),
]);


export interface TranscriptAnswer {
  work_item: string;
  slug?: string;
  dispatches: TranscriptDispatch[] | null;
  selection: TranscriptSelection;
  entries: TranscriptEntry[] | null;
  total: number;
  after: number;
  next_after: number;
  more: boolean;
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

export interface TranscriptDispatch {
  spawn: number;
  step: string;
  round?: number;
  harness: string;
  resume?: boolean;
  started_at?: string;
  running?: boolean;
  missing?: boolean;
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

export interface TranscriptEntry {
  seq: number;
  spawn: number;
  at?: string;
  role: string;
  kind: string;
  text?: string;
  tool?: string;
  tool_call_id?: string;
  input?: string;
  is_error?: boolean;
  truncated?: boolean;
  full_chars?: number;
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

export interface TranscriptSelection {
  step?: string;
  round?: number;
  spawn?: number;
  spawns: number[] | null;
}
export const TranscriptSelection: GoType<TranscriptSelection> = go.struct("protocol.TranscriptSelection", () => [
  go.field("step", go.string, 'omitempty'),
  go.field("round", go.int, 'omitempty'),
  go.field("spawn", go.int, 'omitempty'),
  go.field("spawns", go.slice(go.int)),
]);

export interface WatchBlocked {
  kind: string;
  step?: string;
  reason: string;
  required_action?: string;
  evidence?: string;
}
export const WatchBlocked: GoType<WatchBlocked> = go.struct("protocol.WatchBlocked", () => [
  go.field("kind", go.string),
  go.field("step", go.string, 'omitempty'),
  go.field("reason", go.string),
  go.field("required_action", go.string, 'omitempty'),
  go.field("evidence", go.string, 'omitempty'),
]);

export interface WatchDeclaredStep {
  id: string;
  on_fail: string | null;
  skippable: boolean;
}
export const WatchDeclaredStep: GoType<WatchDeclaredStep> = go.struct("protocol.WatchDeclaredStep", () => [
  go.field("id", go.string),
  go.field("on_fail", go.ptr(go.string)),
  go.field("skippable", go.bool),
]);

export interface WatchExecution {
  workflow_status: string;
  current_step: string;
  updated_at?: string;
  steps?: Record<string, WatchStep> | null;
  blocked?: WatchBlocked | null;
  declared_steps?: WatchDeclaredStep[] | null;
  overrides?: Record<string, WatchOverride> | null;
  rewinds?: WatchRewinds | null;
}
export const WatchExecution: GoType<WatchExecution> = go.struct("protocol.WatchExecution", () => [
  go.field("workflow_status", go.string),
  go.field("current_step", go.string),
  go.field("updated_at", go.string, 'omitempty'),
  go.field("steps", go.map(WatchStep), 'omitempty'),
  go.field("blocked", go.ptr(WatchBlocked), 'omitempty'),
  go.field("declared_steps", go.slice(WatchDeclaredStep), 'omitempty'),
  go.field("overrides", go.map(WatchOverride), 'omitempty'),
  go.field("rewinds", go.ptr(WatchRewinds), 'omitempty'),
]);

export interface WatchJob {
  status: string;
  last_progress_ago_sec?: number | null;
  origin?: Origin | null;
}
export const WatchJob: GoType<WatchJob> = go.struct("protocol.WatchJob", () => [
  go.field("status", go.string),
  go.field("last_progress_ago_sec", go.ptr(go.int), 'omitempty'),
  go.field("origin", go.ptr(Origin), 'omitempty'),
]);

export interface WatchOverride {
  models?: string[] | null;
  skip?: boolean | null;
  pending?: boolean;
}
export const WatchOverride: GoType<WatchOverride> = go.struct("protocol.WatchOverride", () => [
  go.field("models", go.slice(go.string), 'omitempty'),
  go.field("skip", go.ptr(go.bool), 'omitempty'),
  go.field("pending", go.bool, 'omitempty'),
]);

export interface WatchProgress {
  command?: string;
  command_age_sec?: number | null;
  recent_files?: string[] | null;
  tool_calls?: number | null;
  wait_calls?: number | null;
  wait_seconds?: number | null;
  context?: ContextUsage | null;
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

export interface WatchRewinds {
  agent: number;
  max_rewinds: number;
  owner: number;
  uncounted: number;
  max_uncounted_rewinds: number;
}
export const WatchRewinds: GoType<WatchRewinds> = go.struct("protocol.WatchRewinds", () => [
  go.field("agent", go.int),
  go.field("max_rewinds", go.int),
  go.field("owner", go.int),
  go.field("uncounted", go.int),
  go.field("max_uncounted_rewinds", go.int),
]);

export interface WatchSnapshot {
  work_item: string;
  holder_machine?: string;
  slug?: string;
  known: boolean;
  queued?: boolean;
  job?: WatchJob | null;
  execution?: WatchExecution | null;
  hub_status?: string;
  progress?: WatchProgress | null;
  summary?: string | null;
  summary_error?: string | null;
  summary_age_sec?: number | null;
  summary_capped?: boolean | null;
  landing_lock?: api.LeaseProjection | null;
  lock_only?: boolean;
  progress_error?: string;
  events: EventEntry[] | null;
  last_seq: number;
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

export interface WatchStep {
  status: string;
  started_at?: string;
}
export const WatchStep: GoType<WatchStep> = go.struct("protocol.WatchStep", () => [
  go.field("status", go.string),
  go.field("started_at", go.string, 'omitempty'),
]);

export interface WatchVerifyQueue {
  position: number;
  reason: string;
  since: string;
}
export const WatchVerifyQueue: GoType<WatchVerifyQueue> = go.struct("protocol.WatchVerifyQueue", () => [
  go.field("position", go.int),
  go.field("reason", go.string),
  go.field("since", go.string),
]);
