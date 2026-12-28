package api

// A station adds its live summary to its heartbeat; AIHub keeps the last one per
// machine in memory only and serves it filtered by the caller's readable projects.

// TelemetryVersion in the heartbeat answer says AIHub keeps a live summary. A
// station whose answer lacks it sends none: an older AIHub would drop it unread.
const TelemetryVersion = 1

// MachineLive is the station's own jobs and slots at AsOf. Each one replaces the
// machine's previous one whole, unless its AsOf is older: two beats can cross.
type MachineLive struct {
	// AsOf is RFC 3339 on the station's own clock, which the machine
	// signature holds to ±300 s of AIHub's.
	AsOf  string           `json:"as_of"`
	Slots MachineLiveSlots `json:"slots"`
	// Drain is why the station takes no new work: "" (it does), "upgrade",
	// "connection" or "remote".
	Drain string           `json:"drain"`
	Jobs  []MachineLiveJob `json:"jobs"`
	// Capabilities are the ids of .polyforge/capabilities.json this
	// station's checks found.
	Capabilities []string `json:"capabilities,omitempty"`
}

type MachineLiveSlots struct {
	Max       int `json:"max"`
	Busy      int `json:"busy"`
	Pending   int `json:"pending"`
	TasksMax  int `json:"tasks_max"`
	TasksBusy int `json:"tasks_busy"`
}

type MachineLiveJob struct {
	WI string `json:"wi"`
	// State is passed through unread: "claiming", "running", "recovering",
	// "sealing" or "paused".
	State string `json:"state"`
	// The current dispatch.
	Step          string `json:"step,omitempty"`
	Round         int    `json:"round,omitempty"`
	SpawnN        int    `json:"spawn_n,omitempty"`
	Harness       string `json:"harness,omitempty"`
	Model         string `json:"model,omitempty"`
	Effort        string `json:"effort,omitempty"`
	StepStartedAt string `json:"step_started_at,omitempty"`
	// Throttled: the current dispatch last met a rate limit.
	Throttled  bool     `json:"throttled"`
	ContextPct *float64 `json:"context_pct,omitempty"`
}

// The ?mine= values: the caller's own work items. "" = no narrowing, any other
// value is CORE-400. An answer echoes the value it applied, so a client that
// finds no echo knows the AIHub predates the parameter and refuses rather than
// show the unfiltered list.
const (
	MineReported = "reported"
	// MineAssigned: a claim assigns the work item to the machine's operator.
	MineAssigned = "assigned"
	// MineRan: it runs on a machine the caller operates.
	MineRan = "ran"
	MineAny = "any"
)

type FleetLive struct {
	// AsOf is AIHub's clock when it answered.
	AsOf string `json:"as_of"`
	Mine string `json:"mine,omitempty"`
	// A machine whose last summary is older than StaleAfterSeconds (two
	// heartbeats) is marked stale, older than DropAfterSeconds forgotten.
	StaleAfterSeconds int64 `json:"stale_after_seconds"`
	DropAfterSeconds  int64 `json:"drop_after_seconds"`
	// AdminView: the caller reads the whole fleet. Without it the answer
	// lists only the machines running a work item the caller may read, with
	// those jobs and nothing else of the machine.
	AdminView bool               `json:"admin_view"`
	Machines  []FleetLiveMachine `json:"machines"`
}

type FleetLiveMachine struct {
	MachineID string `json:"machine_id"`
	// OperatorID, Slots, Drain and Capabilities are the admin view's only.
	OperatorID string `json:"operator_id,omitempty"`
	// ReceivedAt and AgeSeconds are on AIHub's clock, AsOf on the station's.
	ReceivedAt   string            `json:"received_at"`
	AsOf         string            `json:"as_of"`
	AgeSeconds   int64             `json:"age_seconds"`
	Stale        bool              `json:"stale"`
	Slots        *MachineLiveSlots `json:"slots,omitempty"`
	Drain        string            `json:"drain,omitempty"`
	Capabilities []string          `json:"capabilities,omitempty"`
	Jobs         []FleetLiveJob    `json:"jobs"`
}

// FleetLiveJob adds the project and slug, which AIHub resolves: a job whose
// work item it does not hold is never listed.
type FleetLiveJob struct {
	MachineLiveJob
	Project string `json:"project"`
	Slug    string `json:"slug"`
}
