package pfstatus

import "github.com/silgrid/polyforge/conformance/go/oracle/protocol"

type StatusResponse struct {
	MachineID            string                   `json:"machine_id"`
	Version              string                   `json:"version,omitempty"`
	DisplayName          string                   `json:"display_name,omitempty"`
	Auto                 bool                     `json:"auto"`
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
	WorkItemID         string                     `json:"work_item_id"`
	Profile            string                     `json:"profile,omitempty"`
	Slug               string                     `json:"slug,omitempty"`
	Status             string                     `json:"status"`
	SpawnN             int                        `json:"spawn_n,omitempty"`
	SessionFingerprint string                     `json:"session_fingerprint,omitempty"`
	AgentPID           int                        `json:"agent_pid,omitempty"`
	StepAgeSec         *int64                     `json:"step_age_sec,omitempty"`
	LastWorkAgoSec     *int64                     `json:"last_work_ago_sec,omitempty"`
	Candidate          string                     `json:"candidate,omitempty"`
	WaitCalls          *int64                     `json:"wait_calls,omitempty"`
	WaitSeconds        *int64                     `json:"wait_seconds,omitempty"`
	Context            *protocol.ContextUsage     `json:"context,omitempty"`
	RetryInSec         *int64                     `json:"retry_in_sec,omitempty"`
	RetryCause         string                     `json:"retry_cause,omitempty"`
	VerifyQueue        *protocol.WatchVerifyQueue `json:"verify_queue,omitempty"`
	Origin             *protocol.Origin           `json:"origin,omitempty"`
	PauseSettled       bool                       `json:"pause_settled,omitempty"`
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
