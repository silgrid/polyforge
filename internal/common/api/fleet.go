package api

// fleet.go: the fleet's live wire contract (polyforge#286 dev.31,
// ARCH-TELEMETRY §2.2 and §4.1–4.2). A station adds its live summary to the
// heartbeat it already sends; AIHub keeps the last one per machine in memory
// only (no table, no deploy/sql) and serves it back, filtered by the
// caller's readable projects, on GET /api/v1/fleet/live. The same ?mine=
// values narrow that answer and the work-item lists.

// TelemetryVersion is the version AIHub answers in the heartbeat result
// once it keeps a heartbeat's live summary: 1 = the live summary
// (MachineHeartbeat.Live) and GET /api/v1/fleet/live. A station whose
// heartbeat answer lacks it sends no live summary (an older AIHub would
// drop the field unread) — the MachineFaceVersion way of negotiating.
const TelemetryVersion = 1

// MachineLive is a heartbeat's live summary: the station's own jobs and
// slots at AsOf, the projection of its GET /status. Each heartbeat that
// carries one replaces the machine's previous one whole; one whose AsOf is
// older than the kept one is dropped (two beats can cross in flight).
type MachineLive struct {
	// AsOf is when the station took the summary, RFC 3339 on its own clock
	// (the machine signature already holds that clock to ±300 s of AIHub's).
	AsOf  string           `json:"as_of"`
	Slots MachineLiveSlots `json:"slots"`
	// Drain is why the station takes no new work: "" (it does), "upgrade",
	// "connection" or "remote".
	Drain string           `json:"drain"`
	Jobs  []MachineLiveJob `json:"jobs"`
	// Capabilities are the capability ids this station's checks found
	// (the repositories' .polyforge/capabilities.json): what a preparation
	// reads to tell whether any host can run a work item needing them.
	Capabilities []string `json:"capabilities,omitempty"`
}

// MachineLiveSlots is a station's concurrency: work-item slots (max, busy,
// pending to start) and task slots (max, busy).
type MachineLiveSlots struct {
	Max       int `json:"max"`
	Busy      int `json:"busy"`
	Pending   int `json:"pending"`
	TasksMax  int `json:"tasks_max"`
	TasksBusy int `json:"tasks_busy"`
}

// MachineLiveJob is one work item a station holds, as its GET /status
// shows it.
type MachineLiveJob struct {
	// WI is the work item's id (wi_…).
	WI string `json:"wi"`
	// State: "claiming", "running", "needs_input", "recovering",
	// "sealing" or "paused" (a value AIHub passes through unread).
	State string `json:"state"`
	// The current dispatch: its step, round and spawn count, harness,
	// model and effort, and when the step started (RFC 3339).
	Step          string `json:"step,omitempty"`
	Round         int    `json:"round,omitempty"`
	SpawnN        int    `json:"spawn_n,omitempty"`
	Harness       string `json:"harness,omitempty"`
	Model         string `json:"model,omitempty"`
	Effort        string `json:"effort,omitempty"`
	StepStartedAt string `json:"step_started_at,omitempty"`
	// Throttled: the current dispatch last met a rate limit.
	Throttled bool `json:"throttled"`
	// ContextPct is the dispatch's context use in percent, when known.
	ContextPct *float64 `json:"context_pct,omitempty"`
	// Question is the open question of a needs_input job.
	Question *MachineLiveQuestion `json:"question,omitempty"`
}

// MachineLiveQuestion is a job's open question: its id, since when it is
// open (RFC 3339), and a summary of at most 200 characters (the station
// cuts it).
type MachineLiveQuestion struct {
	ID      string `json:"id"`
	Since   string `json:"since"`
	Summary string `json:"summary"`
}

// The ?mine= values of GET /api/v1/work-items, /work-items/summary and
// /fleet/live: the caller's own work items. "" (absent) = no narrowing; any
// other value is CORE-400. An answer echoes the value it applied in its
// "mine" field, so a client that asked for one and finds no echo knows the
// AIHub predates the parameter (an AIHub ignores a query parameter it does
// not know) and refuses rather than show the unfiltered list.
const (
	// MineReported: the caller reported the work item (reporter).
	MineReported = "reported"
	// MineAssigned: the work item is assigned to the caller (assignee —
	// a claim assigns it to the claiming machine's operator).
	MineAssigned = "assigned"
	// MineRan: the work item runs on a machine the caller operates (its
	// current session's machine, session_machine; on /fleet/live the
	// machine whose heartbeat carried the job).
	MineRan = "ran"
	// MineAny: any of the three.
	MineAny = "any"
)

// FleetLive is the GET /api/v1/fleet/live answer: the machines whose last
// live summary AIHub still keeps, each with the jobs the caller may see.
type FleetLive struct {
	// AsOf is AIHub's clock when it answered (RFC 3339).
	AsOf string `json:"as_of"`
	// Mine echoes the ?mine= value applied (absent when none was asked).
	Mine string `json:"mine,omitempty"`
	// StaleAfterSeconds: a machine whose last summary is older is marked
	// stale (two heartbeat periods); DropAfterSeconds: one older is
	// forgotten (the machines face's stale threshold, 300 s by default).
	StaleAfterSeconds int64 `json:"stale_after_seconds"`
	DropAfterSeconds  int64 `json:"drop_after_seconds"`
	// AdminView: the caller reads the whole fleet — every machine AIHub
	// keeps a summary of, with its operator, slots and drain. Without it the
	// answer lists only the machines running a work item the caller may
	// read, with their jobs and nothing else of the machine.
	AdminView bool               `json:"admin_view"`
	Machines  []FleetLiveMachine `json:"machines"`
}

// FleetLiveMachine is one machine of the fleet's live view.
type FleetLiveMachine struct {
	MachineID string `json:"machine_id"`
	// OperatorID, Slots, Drain and Capabilities are the admin view's only.
	OperatorID string `json:"operator_id,omitempty"`
	// ReceivedAt is AIHub's clock at the heartbeat that brought the
	// summary, AsOf the station's own stamp on it, AgeSeconds AIHub's age
	// of it and Stale whether that age is past StaleAfterSeconds.
	ReceivedAt string            `json:"received_at"`
	AsOf       string            `json:"as_of"`
	AgeSeconds int64             `json:"age_seconds"`
	Stale      bool              `json:"stale"`
	Slots      *MachineLiveSlots `json:"slots,omitempty"`
	Drain      string            `json:"drain,omitempty"`
	// Capabilities are the admin view's too: what the machine's checks
	// found (MachineLive.Capabilities).
	Capabilities []string       `json:"capabilities,omitempty"`
	Jobs         []FleetLiveJob `json:"jobs"`
}

// FleetLiveJob is one job of the live view: the station's own job row plus
// the work item's project and slug, which AIHub resolves (a job whose work
// item this AIHub does not hold is never listed).
type FleetLiveJob struct {
	MachineLiveJob
	Project string `json:"project"`
	Slug    string `json:"slug"`
}
