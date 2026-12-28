package protocol

import "github.com/silgrid/polyforge/internal/common/api"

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
