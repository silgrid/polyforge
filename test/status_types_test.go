package test

import (
	"encoding/json"

	"github.com/silgrid/polyforge/internal/common/api"
)

type StatusResponse struct {
	MachineID            string                   `json:"machine_id"`
	Version              string                   `json:"version,omitempty"`
	DisplayName          string                   `json:"display_name,omitempty"`
	Workspaces           []string                 `json:"workspaces"`
	WorkflowsDir         string                   `json:"workflows_dir,omitempty"`
	CustomWorkflowsDir   string                   `json:"custom_workflows_dir,omitempty"`
	Harnesses            map[string]HarnessStatus `json:"harnesses,omitempty"`
	ShuttingDown         bool                     `json:"shutting_down"`
	EnvNames             []string                 `json:"env_names,omitempty"`
	PiModelsEnvRefs      []string                 `json:"pi_models_env_refs,omitempty"`
	CommandPath          string                   `json:"command_path,omitempty"`
	StepPath             string                   `json:"step_path,omitempty"`
	Jobs                 []StatusJob              `json:"jobs"`
	Queue                QueueStats               `json:"queue"`
	ModelHealth          *ModelHealthSummary      `json:"model_health,omitempty"`
	Supervision          *SupervisionStatus       `json:"supervision,omitempty"`
	Reload               *ReloadStatus            `json:"reload,omitempty"`
	MachineFace          map[string]any           `json:"machine_face,omitempty"`
	Tasks                *TaskSummary             `json:"tasks,omitempty"`
	BackgroundModelCalls *BackgroundCalls         `json:"background_model_calls,omitempty"`
	ExecutionDisabled    string                   `json:"execution_disabled,omitempty"`
	Cells                []ProfileInfo            `json:"cells,omitempty"`
}

type SupervisionStatus struct {
	StepTimeout string `json:"step_timeout"`
	StallWindow string `json:"stall_window"`
}

type HarnessStatus struct {
	Bin                 string                `json:"bin"`
	Found               bool                  `json:"found"`
	Path                string                `json:"path,omitempty"`
	Version             string                `json:"version,omitempty"`
	Verified            bool                  `json:"verified,omitempty"`
	MinVersion          string                `json:"min_version,omitempty"`
	VersionError        string                `json:"version_error,omitempty"`
	AuthTokenEnv        string                `json:"auth_token_env,omitempty"`
	APIKeyEnv           string                `json:"api_key_env,omitempty"`
	BaseURLEnv          string                `json:"base_url_env,omitempty"`
	SettingsEnv         map[string]string     `json:"settings_env,omitempty"`
	HarnessDirs         map[string]HarnessDir `json:"harness_dirs,omitempty"`
	SettingsWarning     string                `json:"settings_warning,omitempty"`
	SettingsPermissions map[string]int        `json:"settings_permissions,omitempty"`
	BackgroundTasks     string                `json:"background_tasks,omitempty"`
	ConfigRoot          string                `json:"config_root,omitempty"`
	Credential          string                `json:"credential,omitempty"`
	CredentialsFile     string                `json:"credentials_file,omitempty"`
}

type HarnessDir struct {
	Path   string `json:"path,omitempty"`
	Exists bool   `json:"exists"`
}

type StatusJob struct {
	WorkItemID         string            `json:"work_item_id"`
	Profile            string            `json:"profile,omitempty"`
	Slug               string            `json:"slug,omitempty"`
	Status             string            `json:"status"`
	SpawnN             int               `json:"spawn_n,omitempty"`
	SessionFingerprint string            `json:"session_fingerprint,omitempty"`
	AgentPID           int               `json:"agent_pid,omitempty"`
	StepAgeSec         *int64            `json:"step_age_sec,omitempty"`
	LastWorkAgoSec     *int64            `json:"last_work_ago_sec,omitempty"`
	Candidate          string            `json:"candidate,omitempty"`
	WaitCalls          *int64            `json:"wait_calls,omitempty"`
	WaitSeconds        *int64            `json:"wait_seconds,omitempty"`
	Context            *ContextUsage     `json:"context,omitempty"`
	RetryInSec         *int64            `json:"retry_in_sec,omitempty"`
	RetryCause         string            `json:"retry_cause,omitempty"`
	VerifyQueue        *WatchVerifyQueue `json:"verify_queue,omitempty"`
	Origin             *Origin           `json:"origin,omitempty"`
	PauseSettled       bool              `json:"pause_settled,omitempty"`
}

type QueueStats struct {
	Pending       int `json:"pending"`
	Running       int `json:"running"`
	MaxConcurrent int `json:"max_concurrent"`
	MaxConfigured int `json:"max_configured,omitempty"`
}

type ModelHealthSummary struct {
	Window   ModelHealthWindow    `json:"window"`
	Warnings []ModelHealthWarning `json:"warnings"`
}

type ModelHealthWindow struct {
	Duration string `json:"duration"`
	From     string `json:"from"`
	To       string `json:"to"`
}

type ModelHealthWarning struct {
	Model       string  `json:"model"`
	Effort      string  `json:"effort,omitempty"`
	Step        string  `json:"step,omitempty"`
	Rule        string  `json:"rule"`
	ModelDeaths int     `json:"model_deaths"`
	Dispatches  int     `json:"dispatches,omitempty"`
	Rate        float64 `json:"rate,omitempty"`
}

type TaskSummary struct {
	Running     int `json:"running"`
	Limit       int `json:"limit"`
	Completed   int `json:"completed"`
	Capped      int `json:"capped"`
	Failed      int `json:"failed"`
	Interrupted int `json:"interrupted"`
}

type ReloadStatus struct {
	Pending    []string           `json:"pending,omitempty"`
	Overridden []string           `json:"overridden,omitempty"`
	Outcomes   []ConfigKeyOutcome `json:"outcomes,omitempty"`
}

type ConfigKeyOutcome struct {
	Key    string `json:"key"`
	Class  string `json:"class,omitempty"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

type ProfileInfo struct {
	Profile               string   `json:"profile"`
	File                  string   `json:"file"`
	State                 string   `json:"state"`
	Valid                 bool     `json:"valid"`
	Reason                string   `json:"reason,omitempty"`
	Server                string   `json:"server,omitempty"`
	Workspaces            []string `json:"workspaces"`
	DataDir               string   `json:"data_dir,omitempty"`
	MachineID             string   `json:"machine_id,omitempty"`
	Heartbeat             string   `json:"heartbeat,omitempty"`
	ExecutionDisabled     string   `json:"execution_disabled,omitempty"`
	CellMaxConcurrentJobs int      `json:"cell_max_concurrent_jobs,omitempty"`
	MaxConcurrent         int      `json:"max_concurrent,omitempty"`
	Running               int      `json:"running"`
	Pending               int      `json:"pending"`
	Draining              bool     `json:"draining,omitempty"`
	PendingChange         string   `json:"pending_change"`
}

type BackgroundCalls struct {
	Bound   int `json:"bound"`
	Running int `json:"running"`
}

type WatchSnapshot struct {
	WorkItem        string               `json:"work_item"`
	HolderMachine   string               `json:"holder_machine,omitempty"`
	Slug            string               `json:"slug,omitempty"`
	Known           bool                 `json:"known"`
	Queued          bool                 `json:"queued,omitempty"`
	Job             *WatchJob            `json:"job,omitempty"`
	Execution       *WatchExecution      `json:"execution,omitempty"`
	HubStatus       string               `json:"hub_status,omitempty"`
	Progress        *WatchProgress       `json:"progress,omitempty"`
	Summary         *string              `json:"summary,omitempty"`
	SummaryError    *string              `json:"summary_error,omitempty"`
	SummaryAgeSec   *int64               `json:"summary_age_sec,omitempty"`
	SummaryCapped   *bool                `json:"summary_capped,omitempty"`
	LeaseProjection *api.LeaseProjection `json:"landing_lock,omitempty"`
	LockOnly        bool                 `json:"lock_only,omitempty"`
	ProgressError   string               `json:"progress_error,omitempty"`
	Events          []EventEntry         `json:"events"`
	LastSeq         int64                `json:"last_seq"`
}

type WatchVerifyQueue struct {
	Position int    `json:"position"`
	Reason   string `json:"reason"`
	Since    string `json:"since"`
}

type WatchJob struct {
	Status             string  `json:"status"`
	LastProgressAgoSec *int64  `json:"last_progress_ago_sec,omitempty"`
	Origin             *Origin `json:"origin,omitempty"`
}

type Origin struct {
	Kind  string `json:"kind"`
	Owner string `json:"owner,omitempty"`
}

type WatchExecution struct {
	WorkflowStatus string                   `json:"workflow_status"`
	CurrentStep    string                   `json:"current_step"`
	UpdatedAt      string                   `json:"updated_at,omitempty"`
	Steps          map[string]WatchStep     `json:"steps,omitempty"`
	Blocked        *WatchBlocked            `json:"blocked,omitempty"`
	DeclaredSteps  []WatchDeclaredStep      `json:"declared_steps,omitempty"`
	Overrides      map[string]WatchOverride `json:"overrides,omitempty"`
	Rewinds        *WatchRewinds            `json:"rewinds,omitempty"`
}

type WatchOverride struct {
	Models  []string `json:"models,omitempty"`
	Skip    *bool    `json:"skip,omitempty"`
	Pending bool     `json:"pending,omitempty"`
}

type WatchRewinds struct {
	Agent               int64 `json:"agent"`
	MaxRewinds          int   `json:"max_rewinds"`
	Owner               int64 `json:"owner"`
	Uncounted           int64 `json:"uncounted"`
	MaxUncountedRewinds int   `json:"max_uncounted_rewinds"`
}

type WatchDeclaredStep struct {
	ID        string  `json:"id"`
	OnFail    *string `json:"on_fail"`
	Skippable bool    `json:"skippable"`
}

type WatchStep struct {
	Status    string `json:"status"`
	StartedAt string `json:"started_at,omitempty"`
}

type WatchBlocked struct {
	Kind           string `json:"kind"`
	Step           string `json:"step,omitempty"`
	Reason         string `json:"reason"`
	RequiredAction string `json:"required_action,omitempty"`
	Evidence       string `json:"evidence,omitempty"`
}

type WatchProgress struct {
	Command       string        `json:"command,omitempty"`
	CommandAgeSec *int64        `json:"command_age_sec,omitempty"`
	RecentFiles   []string      `json:"recent_files,omitempty"`
	ToolCalls     *int64        `json:"tool_calls,omitempty"`
	WaitCalls     *int64        `json:"wait_calls,omitempty"`
	WaitSeconds   *int64        `json:"wait_seconds,omitempty"`
	Context       *ContextUsage `json:"context,omitempty"`
}

type ContextUsage struct {
	Tokens  *int64   `json:"tokens,omitempty"`
	Window  *int64   `json:"window,omitempty"`
	Percent *float64 `json:"percent,omitempty"`
	Model   string   `json:"model,omitempty"`
	AsOf    string   `json:"as_of,omitempty"`
}

type EventEntry struct {
	At   string          `json:"at"`
	Kind string          `json:"kind"`
	WI   string          `json:"work_item,omitempty"`
	Body json.RawMessage `json:"body,omitempty"`
	Seq  int64           `json:"seq,omitempty"`
}

const evQueueFetchDenied = "queue_fetch_denied"
