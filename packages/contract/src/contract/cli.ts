// cli.ts — @polyforge/contract/host's `cli`: the wire types of the station's pf face (the CLI ↔ station JSON bodies
// and the --json documents), each an interface and its Go type descriptor in the Go pf's field order and tag options
// (each field's trailing comment names the Go field and type it mirrors). The TS station and pf are its only
// implementation.

import { go, type GoType } from './gotype.ts';
import * as api from './api.ts';
import * as protocol from './protocol.ts';

/** cli.AdoptResponse */
export interface AdoptResponse {
  work_item_id: string; // WorkItemID string
  source_work_item: string; // SourceWorkItem string
  lane: string; // Lane string
  bound_lane: string; // BoundLane string
  head: string; // Head string
  current_step: string; // CurrentStep string
  workflow_status: string; // WorkflowStatus string
  steps_done: string[] | null; // StepsDone []string
  task_refs: string[] | null; // TaskRefs []string
  wip_refs: string[] | null; // WipRefs []string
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

/** cli.BackgroundCalls */
export interface BackgroundCalls {
  bound: number; // Bound int
  running: number; // Running int
}
export const BackgroundCalls: GoType<BackgroundCalls> = go.struct("cli.BackgroundCalls", () => [
  go.field("bound", go.int),
  go.field("running", go.int),
]);

/** cli.ConfigCheckResponse */
export interface ConfigCheckResponse {
  ok: boolean; // OK bool
}
export const ConfigCheckResponse: GoType<ConfigCheckResponse> = go.struct("cli.ConfigCheckResponse", () => [
  go.field("ok", go.bool),
]);

/** cli.ConfigKeyOutcome */
export interface ConfigKeyOutcome {
  key: string; // Key string
  class?: string; // Class string
  status: string; // Status string
  detail?: string; // Detail string
}
export const ConfigKeyOutcome: GoType<ConfigKeyOutcome> = go.struct("cli.ConfigKeyOutcome", () => [
  go.field("key", go.string),
  go.field("class", go.string, 'omitempty'),
  go.field("status", go.string),
  go.field("detail", go.string, 'omitempty'),
]);

/** cli.ConfigReloadResponse */
export interface ConfigReloadResponse {
  outcomes: ConfigKeyOutcome[] | null; // Outcomes []cli.ConfigKeyOutcome
  pending?: string[] | null; // Pending []string
  overridden?: string[] | null; // Overridden []string
}
export const ConfigReloadResponse: GoType<ConfigReloadResponse> = go.struct("cli.ConfigReloadResponse", () => [
  go.field("outcomes", go.slice(ConfigKeyOutcome)),
  go.field("pending", go.slice(go.string), 'omitempty'),
  go.field("overridden", go.slice(go.string), 'omitempty'),
]);

/** cli.HarnessDir */
export interface HarnessDir {
  path?: string; // Path string
  exists: boolean; // Exists bool
}
export const HarnessDir: GoType<HarnessDir> = go.struct("cli.HarnessDir", () => [
  go.field("path", go.string, 'omitempty'),
  go.field("exists", go.bool),
]);

/** cli.HarnessStatus */
export interface HarnessStatus {
  bin: string; // Bin string
  found: boolean; // Found bool
  path?: string; // Path string
  version?: string; // Version string
  verified?: boolean; // Verified bool
  min_version?: string; // MinVersion string
  version_error?: string; // VersionError string
  auth_token_env?: string; // AuthTokenEnv string
  api_key_env?: string; // APIKeyEnv string
  base_url_env?: string; // BaseURLEnv string
  settings_env?: Record<string, string> | null; // SettingsEnv map[string]string
  harness_dirs?: Record<string, HarnessDir> | null; // HarnessDirs map[string]cli.HarnessDir
  settings_warning?: string; // SettingsWarning string
  settings_permissions?: Record<string, number> | null; // SettingsPermissions map[string]int
  background_tasks?: string; // BackgroundTasks string
  config_root?: string; // ConfigRoot string
  credential?: string; // Credential string
  credentials_file?: string; // CredentialsFile string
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

/** cli.KeyVerifyResponse */
export interface KeyVerifyResponse {
  profile: string; // Profile string
  user: string; // User string
}
export const KeyVerifyResponse: GoType<KeyVerifyResponse> = go.struct("cli.KeyVerifyResponse", () => [
  go.field("profile", go.string),
  go.field("user", go.string),
]);

/** cli.ProfileInfo */
export interface ProfileInfo {
  profile: string; // Profile string
  file: string; // File string
  state: string; // State string
  valid: boolean; // Valid bool
  reason?: string; // Reason string
  server?: string; // Server string
  workspaces: string[] | null; // Workspaces []string
  data_dir?: string; // DataDir string
  machine_id?: string; // MachineID string
  heartbeat?: string; // Heartbeat string
  execution_disabled?: string; // ExecutionDisabled string
  cell_max_concurrent_jobs?: number; // CellMaxConcurrentJobs int
  max_concurrent?: number; // MaxConcurrent int
  running: number; // Running int
  pending: number; // Pending int
  draining?: boolean; // Draining bool
  pending_change: string; // PendingChange string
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

/** cli.ProfilesResponse */
export interface ProfilesResponse {
  dir: string; // Dir string
  profiles: ProfileInfo[] | null; // Profiles []cli.ProfileInfo
  index: ({
    profile: string; // Profile string
    workspace: string; // Workspace string
    projects: string[] | null; // Projects []string
  })[] | null; // Index []cellcfg.IndexEntry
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

/** cli.QueueStats */
export interface QueueStats {
  pending: number; // Pending int
  running: number; // Running int
  max_concurrent: number; // MaxConcurrent int
  max_configured?: number; // MaxConfigured int
}
export const QueueStats: GoType<QueueStats> = go.struct("cli.QueueStats", () => [
  go.field("pending", go.int),
  go.field("running", go.int),
  go.field("max_concurrent", go.int),
  go.field("max_configured", go.int, 'omitempty'),
]);

/** cli.ReloadStatus */
export interface ReloadStatus {
  pending?: string[] | null; // Pending []string
  overridden?: string[] | null; // Overridden []string
  outcomes?: ConfigKeyOutcome[] | null; // Outcomes []cli.ConfigKeyOutcome
}
export const ReloadStatus: GoType<ReloadStatus> = go.struct("cli.ReloadStatus", () => [
  go.field("pending", go.slice(go.string), 'omitempty'),
  go.field("overridden", go.slice(go.string), 'omitempty'),
  go.field("outcomes", go.slice(ConfigKeyOutcome), 'omitempty'),
]);

/** cli.ResumePausedResponse */
export interface ResumePausedResponse {
  resumed: boolean; // Resumed bool
  work_item_id: string; // WorkItemID string
  outcome?: string; // Outcome string
}
export const ResumePausedResponse: GoType<ResumePausedResponse> = go.struct("cli.ResumePausedResponse", () => [
  go.field("resumed", go.bool),
  go.field("work_item_id", go.string),
  go.field("outcome", go.string, 'omitempty'),
]);

/** cli.StatusJob */
export interface StatusJob {
  work_item_id: string; // WorkItemID string
  profile?: string; // Profile string
  slug?: string; // Slug string
  status: string; // Status string
  spawn_n?: number; // SpawnN int
  session_fingerprint?: string; // SessionFingerprint string
  agent_pid?: number; // AgentPID int
  step_age_sec?: number | null; // StepAgeSec *int64
  last_work_ago_sec?: number | null; // LastWorkAgoSec *int64
  candidate?: string; // Candidate string
  wait_calls?: number | null; // WaitCalls *int64
  wait_seconds?: number | null; // WaitSeconds *int64
  context?: protocol.ContextUsage | null; // Context *protocol.ContextUsage
  retry_in_sec?: number | null; // RetryInSec *int64
  retry_cause?: string; // RetryCause string
  verify_queue?: protocol.WatchVerifyQueue | null; // VerifyQueue *protocol.WatchVerifyQueue
  origin?: protocol.Origin | null; // Origin *protocol.Origin
  pause_settled?: boolean; // PauseSettled bool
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

/** cli.SubmittedJob */
export interface SubmittedJob {
  work_item_id: string; // WorkItemID string
  slug: string; // Slug string
  project: string; // Project string
  submitted_at: string; // SubmittedAt string
  waiting_for_slot: boolean; // WaitingForSlot bool
  profile?: string; // Profile string
}
export const SubmittedJob: GoType<SubmittedJob> = go.struct("cli.SubmittedJob", () => [
  go.field("work_item_id", go.string),
  go.field("slug", go.string),
  go.field("project", go.string),
  go.field("submitted_at", go.string),
  go.field("waiting_for_slot", go.bool),
  go.field("profile", go.string, 'omitempty'),
]);

/** One command that holds the host's test gate or waits for it (packages/execution guard GateRow). */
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

/** cli.StatusResponse */
export interface StatusResponse {
  machine_id: string; // MachineID string
  version?: string; // Version string
  display_name?: string; // DisplayName string
  auto: boolean; // Auto bool
  workspaces: string[] | null; // Workspaces []string
  workflows_dir?: string; // WorkflowsDir string
  custom_workflows_dir?: string; // CustomWorkflowsDir string
  harnesses?: Record<string, HarnessStatus> | null; // Harnesses map[string]cli.HarnessStatus
  shutting_down: boolean; // ShuttingDown bool
  env_warnings?: string[] | null; // EnvWarnings []string
  env_names?: string[] | null; // EnvNames []string
  pi_models_env_refs?: string[] | null; // PiModelsEnvRefs []string
  command_path?: string; // CommandPath string
  step_path?: string; // StepPath string
  jobs: StatusJob[] | null; // Jobs []cli.StatusJob
  submitted?: SubmittedJob[] | null; // Submitted []cli.SubmittedJob
  queue: QueueStats; // Queue cli.QueueStats
  supervision?: SupervisionStatus | null; // Supervision *cli.SupervisionStatus
  reload?: ReloadStatus | null; // Reload *cli.ReloadStatus
  machine_face?: Record<string, unknown> | null; // MachineFace map[string]interface {}
  tasks?: TaskSummary | null; // Tasks *task.Summary
  background_model_calls?: BackgroundCalls | null; // BackgroundModelCalls *cli.BackgroundCalls
  test_gate?: TestGate | null;
  execution_disabled?: string; // ExecutionDisabled string
  cells?: ProfileInfo[] | null; // Cells []cli.ProfileInfo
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

/** cli.SubmitResponse */
export interface SubmitResponse {
  accepted: boolean; // Accepted bool
  work_item_id: string; // WorkItemID string
  state?: string; // State string
  queued_reason?: string; // QueuedReason string
  machine_id?: string; // MachineID string
  capsule_path?: string; // CapsulePath string
  missing_repos?: string[] | null; // MissingRepos []string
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

/** cli.SupervisionStatus */
export interface SupervisionStatus {
  step_timeout: string; // StepTimeout string
  stall_window: string; // StallWindow string
}
export const SupervisionStatus: GoType<SupervisionStatus> = go.struct("cli.SupervisionStatus", () => [
  go.field("step_timeout", go.string),
  go.field("stall_window", go.string),
]);

/** cli.UnclassifiedItem */
export interface UnclassifiedItem {
  text: string; // Text string
  count: number; // Count int
  last_at: string; // LastAt string
}
export const UnclassifiedItem: GoType<UnclassifiedItem> = go.struct("cli.UnclassifiedItem", () => [
  go.field("text", go.string),
  go.field("count", go.int),
  go.field("last_at", go.string),
]);

/** cli.UnclassifiedReport */
export interface UnclassifiedReport {
  window_days: number; // WindowDays int
  items: UnclassifiedItem[] | null; // Items []cli.UnclassifiedItem
}
export const UnclassifiedReport: GoType<UnclassifiedReport> = go.struct("cli.UnclassifiedReport", () => [
  go.field("window_days", go.int),
  go.field("items", go.slice(UnclassifiedItem)),
]);

/** cli.WIView */
export interface WIView {
  id: string; // WorkItem.ID string
  slug: string; // WorkItem.Slug string
  seq: number; // WorkItem.Seq int64
  project_id: string; // WorkItem.ProjectID string
  project: string; // WorkItem.ProjectName string
  goal: string; // WorkItem.Goal string
  content: string | null; // WorkItem.Content *string
  parent_id: string | null; // WorkItem.ParentID *string
  status: string; // WorkItem.Status string
  priority: string; // WorkItem.Priority string
  milestone: string | null; // WorkItem.Milestone *string
  labels: string[] | null; // WorkItem.Labels []string
  attrs: Record<string, unknown> | null; // WorkItem.Attrs map[string]interface {}
  reporter: string; // WorkItem.Reporter string
  assignee: string | null; // WorkItem.Assignee *string
  waiting_on: string | null; // WorkItem.WaitingOn *string
  bundle_name: string | null; // WorkItem.BundleName *string
  source: string; // WorkItem.Source string
  created_at: string; // WorkItem.CreatedAt string
  updated_at: string; // WorkItem.UpdatedAt string
  closed_at: string | null; // WorkItem.ClosedAt *string
  landing_lock?: api.LeaseProjection | null; // WorkItem.LeaseProjection *api.LeaseProjection
  session_fingerprint?: string; // SessionFingerprint string
  session_machine?: string; // SessionMachine string
  session_started_at?: string; // SessionStartedAt string
  clean_pause?: boolean; // CleanPause bool
  waiting_for?: api.WaitingBlocker[] | null; // WaitingFor []api.WaitingBlocker
  comments: api.Comment[] | null; // Comments []api.Comment
  acceptance_missing?: boolean; // AcceptanceMissing bool
  analysis_missing?: boolean; // AnalysisMissing bool
  child_failed?: boolean; // ChildFailed bool
  blocker_parked?: boolean; // a dependency blocker parked for a person (前置被搁置)
  cell?: string; // Cell string
  content_facts?: api.ContentFacts | null; // ContentFacts *api.ContentFacts
  child_count?: number; // ChildCount int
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

/** modelhealth.Cell */
export interface ModelhealthCell {
  model: string; // Model string
  effort?: string; // Effort string
  step: string; // Step string
  dispatches: number; // Dispatches int
  successes: number; // Successes int
  model_deaths: number; // ModelDeaths int
  non_model_deaths: number; // NonModelDeaths int
  excluded_deaths: number; // ExcludedDeaths int
  rate: number; // Rate float64
  mean_wall_ms: number; // MeanWallMs int64
  last_cause?: string; // LastCause string
  last_death_at?: string; // LastDeathAt string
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

/** modelhealth.Profile */
export interface ModelhealthProfile {
  window: ModelhealthWindow; // Window modelhealth.Window
  cells: ModelhealthCell[] | null; // Cells []modelhealth.Cell
  warnings: ModelhealthWarning[] | null; // Warnings []modelhealth.Warning
}
export const ModelhealthProfile: GoType<ModelhealthProfile> = go.struct("modelhealth.Profile", () => [
  go.field("window", ModelhealthWindow),
  go.field("cells", go.slice(ModelhealthCell)),
  go.field("warnings", go.slice(ModelhealthWarning)),
]);

/** modelhealth.Summary */
export interface ModelhealthSummary {
  window: ModelhealthWindow; // Window modelhealth.Window
  warnings: ModelhealthWarning[] | null; // Warnings []modelhealth.Warning
}
export const ModelhealthSummary: GoType<ModelhealthSummary> = go.struct("modelhealth.Summary", () => [
  go.field("window", ModelhealthWindow),
  go.field("warnings", go.slice(ModelhealthWarning)),
]);

/** modelhealth.Warning */
export interface ModelhealthWarning {
  model: string; // Model string
  effort?: string; // Effort string
  step?: string; // Step string
  rule: string; // Rule string
  model_deaths: number; // ModelDeaths int
  dispatches?: number; // Dispatches int
  rate?: number; // Rate float64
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

/** modelhealth.Window */
export interface ModelhealthWindow {
  duration: string; // Duration string
  from: string; // From string
  to: string; // To string
}
export const ModelhealthWindow: GoType<ModelhealthWindow> = go.struct("modelhealth.Window", () => [
  go.field("duration", go.string),
  go.field("from", go.string),
  go.field("to", go.string),
]);

/** task.Attempt */
export interface TaskAttempt {
  candidate?: string; // Candidate string
  cause?: string; // Cause string
  evidence?: string; // Evidence string
}
export const TaskAttempt: GoType<TaskAttempt> = go.struct("task.Attempt", () => [
  go.field("candidate", go.string, 'omitempty'),
  go.field("cause", go.string, 'omitempty'),
  go.field("evidence", go.string, 'omitempty'),
]);

/** task.Spec */
export interface TaskSpec {
  project: string; // Project string
  prompt?: string; // Prompt string
  candidates?: string[] | null; // Candidates []string
  max_duration_ns: number; // MaxDuration time.Duration
  max_tokens: number; // MaxTokens int64
  caller_id?: string; // CallerID string
  reporter?: string; // Reporter string
  read_only_tools?: boolean; // ReadOnlyTools bool
  synchronous?: boolean; // Synchronous bool
  analysis_of?: string; // AnalysisOf string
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

/** task.Summary */
export interface TaskSummary {
  running: number; // Running int
  limit: number; // Limit int
  completed: number; // Completed int
  capped: number; // Capped int
  failed: number; // Failed int
  interrupted: number; // Interrupted int
}
export const TaskSummary: GoType<TaskSummary> = go.struct("task.Summary", () => [
  go.field("running", go.int),
  go.field("limit", go.int),
  go.field("completed", go.int),
  go.field("capped", go.int),
  go.field("failed", go.int),
  go.field("interrupted", go.int),
]);

/** task.Task */
export interface TaskTask {
  id: string; // ID string
  spec: TaskSpec; // Spec task.Spec
  state: string; // State task.State
  created_at: string; // CreatedAt time.Time
  started_at?: string; // StartedAt time.Time
  ended_at?: string; // EndedAt time.Time
  candidate?: string; // Candidate string
  wall_consumed_ns: number; // WallConsumed time.Duration
  tokens_consumed: number; // TokensConsumed int64
  report?: string; // Report string
  truncated?: boolean; // Truncated bool
  error?: string; // Error string
  attempts?: TaskAttempt[] | null; // Attempts []task.Attempt
  context?: protocol.ContextUsage | null; // Context *protocol.ContextUsage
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
