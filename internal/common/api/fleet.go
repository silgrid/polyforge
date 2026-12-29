package api

const TelemetryVersion = 1

// An older AsOf is dropped: two beats can cross.
type MachineLive struct {
	AsOf         string           `json:"as_of"`
	Slots        MachineLiveSlots `json:"slots"`
	Drain        string           `json:"drain"`
	Jobs         []MachineLiveJob `json:"jobs"`
	Capabilities []string         `json:"capabilities,omitempty"`
	Agents       []AgentState     `json:"agents,omitempty"`
	Letters      []LetterProgress `json:"letters,omitempty"`
}

const (
	StateBusy     = "busy"
	StateAwaiting = "awaiting"
	StateLost     = "lost"
)

type AgentState struct {
	ID    string `json:"id"`
	State string `json:"state"`
	Since string `json:"since"`
}

type LetterProgress struct {
	ID      string `json:"id"`
	State   string `json:"state"`
	Since   string `json:"since"`
	Said    string `json:"said,omitempty"`
	Tools   int    `json:"tools,omitempty"`
	Command string `json:"command,omitempty"`
}

type MachineLiveSlots struct {
	Max       int `json:"max"`
	Busy      int `json:"busy"`
	Pending   int `json:"pending"`
	TasksMax  int `json:"tasks_max"`
	TasksBusy int `json:"tasks_busy"`
}

type MachineLiveJob struct {
	WI            string   `json:"wi"`
	State         string   `json:"state"`
	Step          string   `json:"step,omitempty"`
	Round         int      `json:"round,omitempty"`
	SpawnN        int      `json:"spawn_n,omitempty"`
	Harness       string   `json:"harness,omitempty"`
	Model         string   `json:"model,omitempty"`
	Effort        string   `json:"effort,omitempty"`
	StepStartedAt string   `json:"step_started_at,omitempty"`
	StateSince    string   `json:"state_since,omitempty"`
	Throttled     bool     `json:"throttled"`
	ContextPct    *float64 `json:"context_pct,omitempty"`
	Public        bool     `json:"public,omitempty"`
}

const (
	MineReported = "reported"
	MineAssigned = "assigned"
	MineRan      = "ran"
	MineAny      = "any"
)

type FleetLive struct {
	AsOf              string             `json:"as_of"`
	Mine              string             `json:"mine,omitempty"`
	StaleAfterSeconds int64              `json:"stale_after_seconds"`
	DropAfterSeconds  int64              `json:"drop_after_seconds"`
	AdminView         bool               `json:"admin_view"`
	Machines          []FleetLiveMachine `json:"machines"`
}

type FleetLiveMachine struct {
	MachineID    string            `json:"machine_id"`
	OperatorID   string            `json:"operator_id,omitempty"`
	ReceivedAt   string            `json:"received_at"`
	AsOf         string            `json:"as_of"`
	AgeSeconds   int64             `json:"age_seconds"`
	Stale        bool              `json:"stale"`
	Slots        *MachineLiveSlots `json:"slots,omitempty"`
	Drain        string            `json:"drain,omitempty"`
	Capabilities []string          `json:"capabilities,omitempty"`
	Jobs         []FleetLiveJob    `json:"jobs"`
}

type FleetLiveJob struct {
	MachineLiveJob
	Project string `json:"project"`
	Slug    string `json:"slug"`
}
