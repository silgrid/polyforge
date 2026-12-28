// The JSON bodies between pf and the station, and pf's --json documents. A descriptor's field order and omitempty are
// what goes over the wire.

import { go, type GoType } from './gotype.ts';
import * as api from './api.ts';
import * as protocol from './protocol.ts';

export interface AdoptResponse {
  work_item_id: string;
  source_work_item: string;
  lane: string;
  bound_lane: string;
  head: string;
  current_step: string;
  workflow_status: string;
  steps_done: string[] | null;
  task_refs: string[] | null;
  wip_refs: string[] | null;
}
export const AdoptResponse: GoType<AdoptResponse> = go.struct("cli.AdoptResponse", () => [
  go.field("work_item_id", go.string),
  go.field("source_work_item", go.string),
  go.field("lane", go.string),
  go.field("bound_lane", go.string),
  go.field("head", go.string),
  go.field("current_step", go.string),
  go.field("workflow_status", go.string),
  go.field("steps_done", go.slice(go.string)),
  go.field("task_refs", go.slice(go.string)),
  go.field("wip_refs", go.slice(go.string)),
]);

export interface BackgroundCalls {
  bound: number;
  running: number;
}
export const BackgroundCalls: GoType<BackgroundCalls> = go.struct("cli.BackgroundCalls", () => [
  go.field("bound", go.int),
  go.field("running", go.int),
]);

export interface ConfigCheckResponse {
  ok: boolean;
}
export const ConfigCheckResponse: GoType<ConfigCheckResponse> = go.struct("cli.ConfigCheckResponse", () => [
  go.field("ok", go.bool),
]);

export interface ConfigKeyOutcome {
  key: string;
  class?: string;
  status: string;
  detail?: string;
}
export const ConfigKeyOutcome: GoType<ConfigKeyOutcome> = go.struct("cli.ConfigKeyOutcome", () => [
  go.field("key", go.string),
  go.field("class", go.string, 'omitempty'),
  go.field("status", go.string),
  go.field("detail", go.string, 'omitempty'),
]);

export interface ConfigReloadResponse {
  outcomes: ConfigKeyOutcome[] | null;
  pending?: string[] | null;
  overridden?: string[] | null;
}
export const ConfigReloadResponse: GoType<ConfigReloadResponse> = go.struct("cli.ConfigReloadResponse", () => [
  go.field("outcomes", go.slice(ConfigKeyOutcome)),
  go.field("pending", go.slice(go.string), 'omitempty'),
  go.field("overridden", go.slice(go.string), 'omitempty'),
]);

export interface HarnessDir {
  path?: string;
  exists: boolean;
}
export const HarnessDir: GoType<HarnessDir> = go.struct("cli.HarnessDir", () => [
  go.field("path", go.string, 'omitempty'),
  go.field("exists", go.bool),
]);

export interface HarnessStatus {
  bin: string;
  found: boolean;
  path?: string;
  version?: string;
  verified?: boolean;
  min_version?: string;
  version_error?: string;
  auth_token_env?: string;
  api_key_env?: string;
  base_url_env?: string;
  settings_env?: Record<string, string> | null;
  harness_dirs?: Record<string, HarnessDir> | null;
  settings_warning?: string;
  settings_permissions?: Record<string, number> | null;
  background_tasks?: string;
  config_root?: string;
  credential?: string;
  credentials_file?: string;
}
export const HarnessStatus: GoType<HarnessStatus> = go.struct("cli.HarnessStatus", () => [
  go.field("bin", go.string),
  go.field("found", go.bool),
  go.field("path", go.string, 'omitempty'),
  go.field("version", go.string, 'omitempty'),
  go.field("verified", go.bool, 'omitempty'),
  go.field("min_version", go.string, 'omitempty'),
  go.field("version_error", go.string, 'omitempty'),
  go.field("auth_token_env", go.string, 'omitempty'),
  go.field("api_key_env", go.string, 'omitempty'),
  go.field("base_url_env", go.string, 'omitempty'),
  go.field("settings_env", go.map(go.string), 'omitempty'),
  go.field("harness_dirs", go.map(HarnessDir), 'omitempty'),
  go.field("settings_warning", go.string, 'omitempty'),
  go.field("settings_permissions", go.map(go.int), 'omitempty'),
  go.field("background_tasks", go.string, 'omitempty'),
  go.field("config_root", go.string, 'omitempty'),
  go.field("credential", go.string, 'omitempty'),
  go.field("credentials_file", go.string, 'omitempty'),
]);

export interface KeyVerifyResponse {
  profile: string;
  user: string;
}
export const KeyVerifyResponse: GoType<KeyVerifyResponse> = go.struct("cli.KeyVerifyResponse", () => [
  go.field("profile", go.string),
  go.field("user", go.string),
]);

export interface ProfileInfo {
  profile: string;
  file: string;
  state: string;
  valid: boolean;
  reason?: string;
  server?: string;
  workspaces: string[] | null;
  data_dir?: string;
  machine_id?: string;
  heartbeat?: string;
  execution_disabled?: string;
  cell_max_concurrent_jobs?: number;
  max_concurrent?: number;
  running: number;
  pending: number;
  draining?: boolean;
  pending_change: string;
}
export const ProfileInfo: GoType<ProfileInfo> = go.struct("cli.ProfileInfo", () => [
  go.field("profile", go.string),
  go.field("file", go.string),
  go.field("state", go.string),
  go.field("valid", go.bool),
  go.field("reason", go.string, 'omitempty'),
  go.field("server", go.string, 'omitempty'),
  go.field("workspaces", go.slice(go.string)),
  go.field("data_dir", go.string, 'omitempty'),
  go.field("machine_id", go.string, 'omitempty'),
  go.field("heartbeat", go.string, 'omitempty'),
  go.field("execution_disabled", go.string, 'omitempty'),
  go.field("cell_max_concurrent_jobs", go.int, 'omitempty'),
  go.field("max_concurrent", go.int, 'omitempty'),
  go.field("running", go.int),
  go.field("pending", go.int),
  go.field("draining", go.bool, 'omitempty'),
  go.field("pending_change", go.string),
]);

export interface ProfilesResponse {
  dir: string;
  profiles: ProfileInfo[] | null;
  index: ({
    profile: string;
    workspace: string;
    projects: string[] | null;
  })[] | null;
}
export const ProfilesResponse: GoType<ProfilesResponse> = go.struct("cli.ProfilesResponse", () => [
  go.field("dir", go.string),
  go.field("profiles", go.slice(ProfileInfo)),
  go.field("index", go.slice(go.struct("cli.ProfilesResponse.index[]", () => [
    go.field("profile", go.string),
    go.field("workspace", go.string),
    go.field("projects", go.slice(go.string)),
  ]))),
]);

export interface QueueStats {
  pending: number;
  running: number;
  max_concurrent: number;
  max_configured?: number;
}
export const QueueStats: GoType<QueueStats> = go.struct("cli.QueueStats", () => [
  go.field("pending", go.int),
  go.field("running", go.int),
  go.field("max_concurrent", go.int),
  go.field("max_configured", go.int, 'omitempty'),
]);

export interface ReloadStatus {
  pending?: string[] | null;
  overridden?: string[] | null;
  outcomes?: ConfigKeyOutcome[] | null;
}
export const ReloadStatus: GoType<ReloadStatus> = go.struct("cli.ReloadStatus", () => [
  go.field("pending", go.slice(go.string), 'omitempty'),
  go.field("overridden", go.slice(go.string), 'omitempty'),
  go.field("outcomes", go.slice(ConfigKeyOutcome), 'omitempty'),
]);

export interface ResumePausedResponse {
  resumed: boolean;
  work_item_id: string;
  outcome?: string;
}
export const ResumePausedResponse: GoType<ResumePausedResponse> = go.struct("cli.ResumePausedResponse", () => [
  go.field("resumed", go.bool),
  go.field("work_item_id", go.string),
  go.field("outcome", go.string, 'omitempty'),
]);

export interface StatusJob {
  work_item_id: string;
  profile?: string;
  slug?: string;
  status: string;
  spawn_n?: number;
  session_fingerprint?: string;
  agent_pid?: number;
  step_age_sec?: number | null;
  last_work_ago_sec?: number | null;
  candidate?: string;
  wait_calls?: number | null;
  wait_seconds?: number | null;
  context?: protocol.ContextUsage | null;
  retry_in_sec?: number | null;
  retry_cause?: string;
  verify_queue?: protocol.WatchVerifyQueue | null;
  origin?: protocol.Origin | null;
  pause_settled?: boolean;
}
export const StatusJob: GoType<StatusJob> = go.struct("cli.StatusJob", () => [
  go.field("work_item_id", go.string),
  go.field("profile", go.string, 'omitempty'),
  go.field("slug", go.string, 'omitempty'),
  go.field("status", go.string),
  go.field("spawn_n", go.int, 'omitempty'),
  go.field("session_fingerprint", go.string, 'omitempty'),
  go.field("agent_pid", go.int, 'omitempty'),
  go.field("step_age_sec", go.ptr(go.int), 'omitempty'),
  go.field("last_work_ago_sec", go.ptr(go.int), 'omitempty'),
  go.field("candidate", go.string, 'omitempty'),
  go.field("wait_calls", go.ptr(go.int), 'omitempty'),
  go.field("wait_seconds", go.ptr(go.int), 'omitempty'),
  go.field("context", go.ptr(protocol.ContextUsage), 'omitempty'),
  go.field("retry_in_sec", go.ptr(go.int), 'omitempty'),
  go.field("retry_cause", go.string, 'omitempty'),
  go.field("verify_queue", go.ptr(protocol.WatchVerifyQueue), 'omitempty'),
  go.field("origin", go.ptr(protocol.Origin), 'omitempty'),
  go.field("pause_settled", go.bool, 'omitempty'),
]);

/** The workflow contracts a host loads: max is the one it implements, min the oldest its adapters read. */
export interface ContractRange {
  min: number;
  max: number;
}
export const ContractRange: GoType<ContractRange> = go.struct("cli.ContractRange", () => [
  go.field("min", go.int),
  go.field("max", go.int),
]);

export interface SubmittedJob {
  work_item_id: string;
  slug: string;
  project: string;
  submitted_at: string;
  waiting_for_slot: boolean;
  profile?: string;
}
export const SubmittedJob: GoType<SubmittedJob> = go.struct("cli.SubmittedJob", () => [
  go.field("work_item_id", go.string),
  go.field("slug", go.string),
  go.field("project", go.string),
  go.field("submitted_at", go.string),
  go.field("waiting_for_slot", go.bool),
  go.field("profile", go.string, 'omitempty'),
]);

/** One command that holds the host's test gate or waits for it. */
export interface TestGateRow { who: string; command: string; exclusive: boolean; since: string; wi?: string }
export const TestGateRow: GoType<TestGateRow> = go.struct("cli.TestGateRow", () => [
  go.field("who", go.string),
  go.field("command", go.string),
  go.field("exclusive", go.bool),
  go.field("since", go.string),
  go.field("wi", go.string, 'omitempty'),
]);
export interface TestGate { held: TestGateRow[] | null; waiting: TestGateRow[] | null }
export const TestGate: GoType<TestGate> = go.struct("cli.TestGate", () => [
  go.field("held", go.slice(TestGateRow)),
  go.field("waiting", go.slice(TestGateRow)),
]);

export interface StatusResponse {
  machine_id: string;
  version?: string;
  display_name?: string;
  auto: boolean;
  workspaces: string[] | null;
  workflows_dir?: string;
  custom_workflows_dir?: string;
  harnesses?: Record<string, HarnessStatus> | null;
  shutting_down: boolean;
  env_warnings?: string[] | null;
  env_names?: string[] | null;
  pi_models_env_refs?: string[] | null;
  command_path?: string;
  step_path?: string;
  jobs: StatusJob[] | null;
  submitted?: SubmittedJob[] | null;
  queue: QueueStats;
  supervision?: SupervisionStatus | null;
  reload?: ReloadStatus | null;
  machine_face?: Record<string, unknown> | null;
  tasks?: TaskSummary | null;
  background_model_calls?: BackgroundCalls | null;
  test_gate?: TestGate | null;
  execution_disabled?: string;
  cells?: ProfileInfo[] | null;
  contract?: ContractRange | null;
}
export const StatusResponse: GoType<StatusResponse> = go.struct("cli.StatusResponse", () => [
  go.field("machine_id", go.string),
  go.field("version", go.string, 'omitempty'),
  go.field("display_name", go.string, 'omitempty'),
  go.field("auto", go.bool),
  go.field("workspaces", go.slice(go.string)),
  go.field("workflows_dir", go.string, 'omitempty'),
  go.field("custom_workflows_dir", go.string, 'omitempty'),
  go.field("harnesses", go.map(HarnessStatus), 'omitempty'),
  go.field("shutting_down", go.bool),
  go.field("env_warnings", go.slice(go.string), 'omitempty'),
  go.field("env_names", go.slice(go.string), 'omitempty'),
  go.field("pi_models_env_refs", go.slice(go.string), 'omitempty'),
  go.field("command_path", go.string, 'omitempty'),
  go.field("step_path", go.string, 'omitempty'),
  go.field("jobs", go.slice(StatusJob)),
  go.field("submitted", go.slice(SubmittedJob), 'omitempty'),
  go.field("queue", QueueStats),
  go.field("supervision", go.ptr(SupervisionStatus), 'omitempty'),
  go.field("reload", go.ptr(ReloadStatus), 'omitempty'),
  go.field("machine_face", go.map(go.any), 'omitempty'),
  go.field("tasks", go.ptr(TaskSummary), 'omitempty'),
  go.field("background_model_calls", go.ptr(BackgroundCalls), 'omitempty'),
  go.field("test_gate", go.ptr(TestGate), 'omitempty'),
  go.field("execution_disabled", go.string, 'omitempty'),
  go.field("cells", go.slice(ProfileInfo), 'omitempty'),
  go.field("contract", go.ptr(ContractRange), 'omitempty'),
]);

export interface SubmitResponse {
  accepted: boolean;
  work_item_id: string;
  state?: string;
  queued_reason?: string;
  machine_id?: string;
  capsule_path?: string;
  missing_repos?: string[] | null;
}
export const SubmitResponse: GoType<SubmitResponse> = go.struct("cli.SubmitResponse", () => [
  go.field("accepted", go.bool),
  go.field("work_item_id", go.string),
  go.field("state", go.string, 'omitempty'),
  go.field("queued_reason", go.string, 'omitempty'),
  go.field("machine_id", go.string, 'omitempty'),
  go.field("capsule_path", go.string, 'omitempty'),
  go.field("missing_repos", go.slice(go.string), 'omitempty'),
]);

export interface SupervisionStatus {
  step_timeout: string;
  stall_window: string;
}
export const SupervisionStatus: GoType<SupervisionStatus> = go.struct("cli.SupervisionStatus", () => [
  go.field("step_timeout", go.string),
  go.field("stall_window", go.string),
]);



export interface WIView {
  id: string;
  slug: string;
  seq: number;
  project_id: string;
  project: string;
  goal: string;
  content: string | null;
  parent_id: string | null;
  status: string;
  priority: string;
  milestone: string | null;
  labels: string[] | null;
  attrs: Record<string, unknown> | null;
  reporter: string;
  assignee: string | null;
  waiting_on: string | null;
  bundle_name: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  landing_lock?: api.LeaseProjection | null;
  session_fingerprint?: string;
  session_machine?: string;
  session_started_at?: string;
  clean_pause?: boolean;
  waiting_for?: api.WaitingBlocker[] | null;
  comments: api.Comment[] | null;
  acceptance_missing?: boolean;
  analysis_missing?: boolean;
  child_failed?: boolean;
  blocker_parked?: boolean; // a dependency blocker parked for a person (前置被搁置)
  cell?: string;
  content_facts?: api.ContentFacts | null;
  child_count?: number;
}
export const WIView: GoType<WIView> = go.struct("cli.WIView", () => [
  go.field("id", go.string),
  go.field("slug", go.string),
  go.field("seq", go.int),
  go.field("project_id", go.string),
  go.field("project", go.string),
  go.field("goal", go.string),
  go.field("content", go.ptr(go.string)),
  go.field("parent_id", go.ptr(go.string)),
  go.field("status", go.string),
  go.field("priority", go.string),
  go.field("milestone", go.ptr(go.string)),
  go.field("labels", go.slice(go.string)),
  go.field("attrs", go.map(go.any)),
  go.field("reporter", go.string),
  go.field("assignee", go.ptr(go.string)),
  go.field("waiting_on", go.ptr(go.string)),
  go.field("bundle_name", go.ptr(go.string)),
  go.field("source", go.string),
  go.field("created_at", go.string),
  go.field("updated_at", go.string),
  go.field("closed_at", go.ptr(go.string)),
  go.field("landing_lock", go.ptr(api.LeaseProjection), 'omitempty'),
  go.field("session_fingerprint", go.string, 'omitempty'),
  go.field("session_machine", go.string, 'omitempty'),
  go.field("session_started_at", go.string, 'omitempty'),
  go.field("clean_pause", go.bool, 'omitempty'),
  go.field("waiting_for", go.slice(api.WaitingBlocker), 'omitempty'),
  go.field("comments", go.slice(api.Comment)),
  go.field("acceptance_missing", go.bool, 'omitempty'),
  go.field("analysis_missing", go.bool, 'omitempty'),
  go.field("child_failed", go.bool, 'omitempty'),
  go.field("blocker_parked", go.bool, 'omitempty'),
  go.field("cell", go.string, 'omitempty'),
  go.field("content_facts", go.ptr(api.ContentFacts), 'omitempty'),
  go.field("child_count", go.int, 'omitempty'),
]);

export interface ModelhealthCell {
  model: string;
  effort?: string;
  step: string;
  dispatches: number;
  successes: number;
  model_deaths: number;
  non_model_deaths: number;
  excluded_deaths: number;
  rate: number;
  mean_wall_ms: number;
  last_cause?: string;
  last_death_at?: string;
}
export const ModelhealthCell: GoType<ModelhealthCell> = go.struct("modelhealth.Cell", () => [
  go.field("model", go.string),
  go.field("effort", go.string, 'omitempty'),
  go.field("step", go.string),
  go.field("dispatches", go.int),
  go.field("successes", go.int),
  go.field("model_deaths", go.int),
  go.field("non_model_deaths", go.int),
  go.field("excluded_deaths", go.int),
  go.field("rate", go.float64),
  go.field("mean_wall_ms", go.int),
  go.field("last_cause", go.string, 'omitempty'),
  go.field("last_death_at", go.string, 'omitempty'),
]);

export interface ModelhealthProfile {
  window: ModelhealthWindow;
  cells: ModelhealthCell[] | null;
  warnings: ModelhealthWarning[] | null;
}
export const ModelhealthProfile: GoType<ModelhealthProfile> = go.struct("modelhealth.Profile", () => [
  go.field("window", ModelhealthWindow),
  go.field("cells", go.slice(ModelhealthCell)),
  go.field("warnings", go.slice(ModelhealthWarning)),
]);

export interface ModelhealthSummary {
  window: ModelhealthWindow;
  warnings: ModelhealthWarning[] | null;
}
export const ModelhealthSummary: GoType<ModelhealthSummary> = go.struct("modelhealth.Summary", () => [
  go.field("window", ModelhealthWindow),
  go.field("warnings", go.slice(ModelhealthWarning)),
]);

export interface ModelhealthWarning {
  model: string;
  effort?: string;
  step?: string;
  rule: string;
  model_deaths: number;
  dispatches?: number;
  rate?: number;
}
export const ModelhealthWarning: GoType<ModelhealthWarning> = go.struct("modelhealth.Warning", () => [
  go.field("model", go.string),
  go.field("effort", go.string, 'omitempty'),
  go.field("step", go.string, 'omitempty'),
  go.field("rule", go.string),
  go.field("model_deaths", go.int),
  go.field("dispatches", go.int, 'omitempty'),
  go.field("rate", go.float64, 'omitempty'),
]);

export interface ModelhealthWindow {
  duration: string;
  from: string;
  to: string;
}
export const ModelhealthWindow: GoType<ModelhealthWindow> = go.struct("modelhealth.Window", () => [
  go.field("duration", go.string),
  go.field("from", go.string),
  go.field("to", go.string),
]);

export interface TaskAttempt {
  candidate?: string;
  cause?: string;
  evidence?: string;
}
export const TaskAttempt: GoType<TaskAttempt> = go.struct("task.Attempt", () => [
  go.field("candidate", go.string, 'omitempty'),
  go.field("cause", go.string, 'omitempty'),
  go.field("evidence", go.string, 'omitempty'),
]);

export interface TaskSpec {
  project: string;
  prompt?: string;
  candidates?: string[] | null;
  max_duration_ns: number;
  max_tokens: number;
  caller_id?: string;
  reporter?: string;
  read_only_tools?: boolean;
  synchronous?: boolean;
  analysis_of?: string;
  title?: string;
}
export const TaskSpec: GoType<TaskSpec> = go.struct("task.Spec", () => [
  go.field("project", go.string),
  go.field("prompt", go.string, 'omitempty'),
  go.field("candidates", go.slice(go.string), 'omitempty'),
  go.field("max_duration_ns", go.duration),
  go.field("max_tokens", go.int),
  go.field("caller_id", go.string, 'omitempty'),
  go.field("reporter", go.string, 'omitempty'),
  go.field("read_only_tools", go.bool, 'omitempty'),
  go.field("synchronous", go.bool, 'omitempty'),
  go.field("analysis_of", go.string, 'omitempty'),
  go.field("title", go.string, 'omitempty'),
]);

export interface TaskSummary {
  running: number;
  limit: number;
  completed: number;
  capped: number;
  failed: number;
  interrupted: number;
}
export const TaskSummary: GoType<TaskSummary> = go.struct("task.Summary", () => [
  go.field("running", go.int),
  go.field("limit", go.int),
  go.field("completed", go.int),
  go.field("capped", go.int),
  go.field("failed", go.int),
  go.field("interrupted", go.int),
]);

export interface TaskTask {
  id: string;
  spec: TaskSpec;
  state: string;
  created_at: string;
  started_at?: string;
  ended_at?: string;
  candidate?: string;
  wall_consumed_ns: number;
  tokens_consumed: number;
  report?: string;
  truncated?: boolean;
  error?: string;
  attempts?: TaskAttempt[] | null;
  context?: protocol.ContextUsage | null;
}
export const TaskTask: GoType<TaskTask> = go.struct("task.Task", () => [
  go.field("id", go.string),
  go.field("spec", TaskSpec),
  go.field("state", go.string),
  go.field("created_at", go.time),
  go.field("started_at", go.time, 'omitempty'),
  go.field("ended_at", go.time, 'omitempty'),
  go.field("candidate", go.string, 'omitempty'),
  go.field("wall_consumed_ns", go.duration),
  go.field("tokens_consumed", go.int),
  go.field("report", go.string, 'omitempty'),
  go.field("truncated", go.bool, 'omitempty'),
  go.field("error", go.string, 'omitempty'),
  go.field("attempts", go.slice(TaskAttempt), 'omitempty'),
  go.field("context", go.ptr(protocol.ContextUsage), 'omitempty'),
]);
