// Package pfstatus is the conformance oracle's copy of the engine status
// document (internal/polyforge/cli/daemon.go StatusResponse at dev.28):
// the JSON `pf --json ops status` prints and GET /status answered. The
// harness reads the engine's state through that CLI and decodes it here.
package pfstatus

import "github.com/silgrid/polyforge/conformance/go/oracle/protocol"

// StatusResponse is the GET /status answer: local bookkeeping + auto switch +
// queue counters. It is NOT workflow execution state (INV-1) — just
// "what this machine is managing". The daemon serves this very type.
type StatusResponse struct {
	MachineID string `json:"machine_id"`
	// Version is the running daemon's own build version:
	// after an install swapped the binary, a daemon still on the old one
	// answers its old version here. Absent on an older daemon.
	Version string `json:"version,omitempty"`
	// DisplayName is the display-only daemon name (default: hostname).
	DisplayName string `json:"display_name,omitempty"`
	// Auto is the auto-pull switch (v2-converge §5); the max-jobs number
	// rides queue.max_concurrent.
	Auto bool `json:"auto"`
	// Workspaces is the mapped workspace set (#113): every [workspace]
	// path the daemon routes capsules into, in mapping declaration
	// order — a multi-workspace daemon never presents one workspace as
	// if it were the only one.
	Workspaces []string `json:"workspaces"`
	// WorkflowsDir is the absolute workflows dir the daemon runs bundles
	// from (pf doctor judges the workspace yaml's step-id keys by it).
	WorkflowsDir string `json:"workflows_dir,omitempty"`
	// Harnesses is the daemon's view of the step harness binaries
	// (polyforge#159): found, version, credential variables set/unset —
	// never a value. Only on GET /status?harnesses=1 (it may run
	// `claude --version`); pf doctor judges the claude harness by it.
	Harnesses    map[string]HarnessStatus `json:"harnesses,omitempty"`
	ShuttingDown bool                     `json:"shutting_down"`
	// EnvWarnings: retired POLYFORGE_* variables the daemon found set to
	// a differing value at boot (no longer read; pf doctor relays them).
	EnvWarnings []string `json:"env_warnings,omitempty"`
	// EnvNames: the NAMES (never values) of the daemon's environment,
	// sorted (env hygiene; pf doctor's "daemon env" check flags
	// credential-looking names outside the ensure allow-list).
	EnvNames []string `json:"env_names,omitempty"`
	// PiModelsEnvRefs: the variable NAMES the step agent dir's
	// models.json interpolates (`$NAME` / `${NAME}`); pf doctor warns on
	// those no ensure-started daemon carries.
	PiModelsEnvRefs []string `json:"pi_models_env_refs,omitempty"`
	// CommandPath is the PATH the daemon's in-process commands (its git
	// and gh) run under: the live [daemon] command_path, else the daemon
	// process's own PATH. A PATH is not a credential.
	CommandPath string `json:"command_path,omitempty"`
	// StepPath is the PATH a step process starts with, before its harness
	// binary's directory: with command_path set, the daemon's pf directory
	// and then command_path (each entry once); unset, the daemon process's
	// own PATH.
	StepPath string      `json:"step_path,omitempty"`
	Jobs     []StatusJob `json:"jobs"`
	Queue    QueueStats  `json:"queue"`
	// ModelHealth is the additive model-health summary:
	// the window and the currently firing warnings, never the full table
	// (that stays `pf ops models`). Absent on an older daemon.
	ModelHealth *ModelHealthSummary `json:"model_health,omitempty"`
	// Supervision is the running daemon's live supervision bounds:
	// T (`step_timeout`) and N (`stall_window`) as Go
	// duration strings. It makes a live reload of those keys observable
	// without a dispatch. Absent on an older daemon.
	Supervision *SupervisionStatus `json:"supervision,omitempty"`
	// Reload is the cli.toml hot-reload summary: keys
	// pending a restart, keys overridden by an explicit daemon flag, and
	// the last reload's per-key outcomes. Absent on an older daemon.
	Reload *ReloadStatus `json:"reload,omitempty"`
	// MachineFace is the cross-machine face state:
	// availability, negotiated role, supersession. Additive.
	MachineFace map[string]any `json:"machine_face,omitempty"`
	// Tasks is the one-shot task agent summary: running
	// count, the concurrency bound (max_concurrent_tasks) and the
	// terminal-state counts. Tasks run
	// outside the job slots, so queue.running never counts them. Absent on
	// an older daemon.
	Tasks *TaskSummary `json:"tasks,omitempty"`
	// BackgroundModelCalls is the Host's one bound over background model
	// calls (every Cell's task lane): {bound, running}. Host aggregate
	// only; absent on an older daemon.
	BackgroundModelCalls *BackgroundCalls `json:"background_model_calls,omitempty"`
	// ExecutionDisabled names why this Cell's execution plane is closed
	// ("" = open): no workspace configured, no model-credential source.
	ExecutionDisabled string `json:"execution_disabled,omitempty"`
	// Cells is the Host aggregate's per-Cell block (GET /status without a
	// profile): one GET /profiles row per Cell. Absent on a Cell's own
	// status.
	Cells []ProfileInfo `json:"cells,omitempty"`
}

// SupervisionStatus is the live supervision bounds GET /status carries
// (0 = unset, the documented default applies).
type SupervisionStatus struct {
	StepTimeout string `json:"step_timeout"`
	StallWindow string `json:"stall_window"`
}

// HarnessStatus is one harness's daemon-side status: binary, version,
// and whether the credential variables are set ("set"/"unset" — never a
// value). The claude entry also carries the harness dirs (polyforge#171:
// the pi step agent dir and session store, beside the operator's
// ~/.claude its steps run on, polyforge#292) and the facts of that
// ~/.claude/settings.json — env block keys (set/unset, never values) and
// permission rule counts — plus its warnings.
type HarnessStatus struct {
	Bin             string                `json:"bin"`
	Found           bool                  `json:"found"`
	Path            string                `json:"path,omitempty"`
	Version         string                `json:"version,omitempty"`
	Verified        bool                  `json:"verified,omitempty"`
	MinVersion      string                `json:"min_version,omitempty"`
	VersionError    string                `json:"version_error,omitempty"`
	AuthTokenEnv    string                `json:"auth_token_env,omitempty"`
	APIKeyEnv       string                `json:"api_key_env,omitempty"`
	BaseURLEnv      string                `json:"base_url_env,omitempty"`
	SettingsEnv     map[string]string     `json:"settings_env,omitempty"`
	HarnessDirs     map[string]HarnessDir `json:"harness_dirs,omitempty"`
	SettingsWarning string                `json:"settings_warning,omitempty"`
	// SettingsPermissions is claude's operator settings.json permission
	// rule counts ({"deny": n, "ask": m}; polyforge#292): under dontAsk a
	// claude step's tool call a deny or ask rule matches is refused.
	SettingsPermissions map[string]int `json:"settings_permissions,omitempty"`
	BackgroundTasks     string         `json:"background_tasks,omitempty"`
	// ConfigRoot is this harness's step config dir of THIS Cell (pi: the
	// step-agent dir; claude: the operator's ~/.claude, the same for every
	// Cell since polyforge#292) — the account page's 配置根
	// (polyforge#142, 85a2 AC2). The daemon fills it; a value never
	// appears.
	ConfigRoot string `json:"config_root,omitempty"`
	// Credential is pi's step-agent auth.json fact ("set"/"unset");
	// claude's credential facts stay SettingsEnv (the env block).
	Credential string `json:"credential,omitempty"`
	// Source is the harness's credential source directory: pi's is the
	// Cell's model-credential source (the operator agent dir the
	// step-agent dir is synced from; a named Cell's declared directory,
	// or the default Cell's for shared-default); claude's is the
	// operator's ~/.claude for every Cell (polyforge#292).
	Source string `json:"source,omitempty"`
	// SourceKind is the source's kind: "operator" (the default Cell's pi,
	// and claude always), "shared-default", "directory" (a named Cell's
	// declared absolute dir) or "none" (no declaration — the Cell's
	// execution plane is closed).
	SourceKind string `json:"source_kind,omitempty"`
	// CredentialsFile is claude's fact of the operator's OAuth login in
	// ~/.claude ("present"/"absent": .credentials.json; a macOS login
	// lives in the Keychain and is not seen here). The file's contents
	// are never read here.
	CredentialsFile string `json:"credentials_file,omitempty"`
}

// HarnessDir is one harness dir's existence fact (polyforge#171:
// step_agent / step_agent_sessions under the harness root; claude_config
// is the operator's ~/.claude, polyforge#292).
type HarnessDir struct {
	Path   string `json:"path,omitempty"`
	Exists bool   `json:"exists"`
}

// StatusJob is one jobs[] bookkeeping entry.
type StatusJob struct {
	WorkItemID string `json:"work_item_id"`
	// Profile is the Cell holding the job (the Host aggregate's rows; a
	// work reference is (profile, work_item_id) — equal ids on two Cells
	// are two jobs).
	Profile string `json:"profile,omitempty"`
	// Slug is the "<project>#<seq>" display name (absent on a job record
	// that predates it: the WORK ITEM column then shows the id).
	Slug   string `json:"slug,omitempty"`
	Status string `json:"status"`
	// SpawnN is the v1.5 B2 derivation counter; SessionFingerprint is
	// the PUBLIC session handle (B3) — the session model's identity
	// pair.
	SpawnN             int    `json:"spawn_n,omitempty"`
	SessionFingerprint string `json:"session_fingerprint,omitempty"`
	AgentPID           int    `json:"agent_pid,omitempty"`
	// NeedsInput/QuestionID carry the D6 owner face: the monitor's
	// pending-question projection merged over the runtime state machine
	// (a job the runtime calls running but the monitor holds a pending
	// question for is presented as needs_input — an agent blocked on a
	// human must never read as merely busy).
	NeedsInput bool   `json:"needs_input,omitempty"`
	QuestionID string `json:"question_id,omitempty"`
	// StepAgeSec / LastWorkAgoSec are the owner liveness face: whole
	// seconds since the current dispatch began and since its harness last
	// did REAL work (nil = none — rendered "-" in the STEP-AGE and
	// LAST-WORK columns). UI-noise records never refresh the work clock,
	// so a wedged-but-chattering job reads as stale, not fresh.
	StepAgeSec     *int64 `json:"step_age_sec,omitempty"`
	LastWorkAgoSec *int64 `json:"last_work_ago_sec,omitempty"`
	// Candidate is the in-flight dispatch's `<harness>:<model>[:<effort>]`
	// (polyforge#176; absent = none in flight or the harness default).
	Candidate string `json:"candidate,omitempty"`
	// WaitCalls / WaitSeconds are the in-flight step's wait calls — bash
	// calls that only `sleep N`, N > 3s — and their summed seconds, over
	// every dispatch of the step this daemon watched: counted and
	// surfaced, never judged; nil = none.
	WaitCalls   *int64 `json:"wait_calls,omitempty"`
	WaitSeconds *int64 `json:"wait_seconds,omitempty"`
	// Context is the in-flight step session's context-window usage;
	// absent outside a dispatch or when unknown.
	Context *protocol.ContextUsage `json:"context,omitempty"`
	// RetryInSec / RetryCause: the current step waits a decided retry
	// backoff before its next dispatch — whole seconds left (rounded up)
	// and the death cause that owes it (absent = no wait owed). Rendered
	// "retry in 3m: upstream_transient" in the RETRY column.
	RetryInSec *int64 `json:"retry_in_sec,omitempty"`
	RetryCause string `json:"retry_cause,omitempty"`
	// VerifyQueue: the job's daemon-run verification waits in the
	// heavy-run admission queue — position, the holding
	// gate, since. Rendered "queued #2: <reason>" in the VERIFY column.
	VerifyQueue *protocol.WatchVerifyQueue `json:"verify_queue,omitempty"`
	// Origin is how the job was submitted (may be absent).
	Origin *protocol.Origin `json:"origin,omitempty"`
	// PauseSettled is set on a paused job whose operator pause FINISHED:
	// its SessionEnd(paused) reached the hub (or the hub's verify
	// confirmed the pause after a restart), with no close of its own
	// pending or parked and no resume under way. Absent otherwise — a
	// paused job without it is still ending its pause. The upgrade drain
	// counts only such a job as idle.
	PauseSettled bool `json:"pause_settled,omitempty"`
}

// QueueStats is the local job queue counters.
type QueueStats struct {
	Pending       int `json:"pending"`
	Running       int `json:"running"`
	MaxConcurrent int `json:"max_concurrent"`
	// MaxConfigured is the daemon's last APPLIED/startup cap:
	// `pf ops max` changes only MaxConcurrent, so a differing pair tells the
	// panel that a temporary ops override is in effect rather than a stale
	// file value. Additive and read-only; absent on an older daemon.
	MaxConfigured int `json:"max_configured,omitempty"`
}

// ModelHealthSummary is the additive model_health object
// (internal/polyforge/modelhealth.Summary at dev.28).
type ModelHealthSummary struct {
	Window   ModelHealthWindow    `json:"window"`
	Warnings []ModelHealthWarning `json:"warnings"`
}

// ModelHealthWindow is modelhealth.Window.
type ModelHealthWindow struct {
	Duration string `json:"duration"`
	From     string `json:"from"`
	To       string `json:"to"`
}

// ModelHealthWarning is modelhealth.Warning.
type ModelHealthWarning struct {
	Model       string  `json:"model"`
	Effort      string  `json:"effort,omitempty"`
	Step        string  `json:"step,omitempty"`
	Rule        string  `json:"rule"`
	ModelDeaths int     `json:"model_deaths"`
	Dispatches  int     `json:"dispatches,omitempty"`
	Rate        float64 `json:"rate,omitempty"`
}

// TaskSummary is the additive tasks block (internal/polyforge/task.Summary
// at dev.28).
type TaskSummary struct {
	Running     int `json:"running"`
	Limit       int `json:"limit"`
	Completed   int `json:"completed"`
	Capped      int `json:"capped"`
	Failed      int `json:"failed"`
	Interrupted int `json:"interrupted"`
}

// ReloadStatus is the reload summary GET /status carries: the keys
// whose new value waits for the next daemon start, the keys an explicit
// daemon flag overrides, and the last reload's per-key outcomes.
type ReloadStatus struct {
	Pending    []string           `json:"pending,omitempty"`
	Overridden []string           `json:"overridden,omitempty"`
	Outcomes   []ConfigKeyOutcome `json:"outcomes,omitempty"`
}

// ConfigKeyOutcome is one key's reload outcome.
type ConfigKeyOutcome struct {
	Key    string `json:"key"`
	Class  string `json:"class,omitempty"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

// ProfileInfo is one Cell of the Host registry. Credentials are never
// carried; the server is the normalized spelling.
type ProfileInfo struct {
	Profile string `json:"profile"`
	File    string `json:"file"`
	// State: serving | degraded | invalid | removed | pending.
	State string `json:"state"`
	Valid bool   `json:"valid"`
	// Reason names why the Cell is invalid or degraded ("" otherwise).
	Reason     string   `json:"reason,omitempty"`
	Server     string   `json:"server,omitempty"`
	Workspaces []string `json:"workspaces"`
	DataDir    string   `json:"data_dir,omitempty"`
	MachineID  string   `json:"machine_id,omitempty"`
	// Heartbeat is the Cell's last heartbeat outcome ("ok", an error, or ""
	// before the first beat).
	Heartbeat string `json:"heartbeat,omitempty"`
	// ExecutionDisabled names why the Cell's execution plane is closed
	// ("" = open): no workspace configured, no model-credential source.
	ExecutionDisabled string `json:"execution_disabled,omitempty"`
	// CellMaxConcurrentJobs is the persisted optional Cell ceiling (0 =
	// none); MaxConcurrent the effective one (0 = only the Host ceiling).
	CellMaxConcurrentJobs int `json:"cell_max_concurrent_jobs,omitempty"`
	MaxConcurrent         int `json:"max_concurrent,omitempty"`
	Running               int `json:"running"`
	Pending               int `json:"pending"`
	// Draining: a connection change waits for the Cell to go idle;
	// PendingChange names it — always present on the row, "" once no
	// change is pending (the documented row shape), so a reader can watch
	// the switch complete.
	Draining      bool   `json:"draining,omitempty"`
	PendingChange string `json:"pending_change"`
}

// BackgroundCalls is the Host's background-model-call bound and use.
type BackgroundCalls struct {
	Bound   int `json:"bound"`
	Running int `json:"running"`
}
