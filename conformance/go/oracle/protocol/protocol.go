package protocol

import "encoding/json"

type RTMsg struct {
	Kind        RTMsgKind `json:"kind"`
	SpawnN      int       `json:"spawn_n"`
	WorkItem    string    `json:"work_item"`
	AgentPID    int       `json:"agent_pid,omitempty"`
	Reason      string    `json:"reason,omitempty"`
	Detail      string    `json:"detail,omitempty"`
	Unconfirmed bool      `json:"unconfirmed,omitempty"`
	SessionID   string    `json:"session_id,omitempty"`
}

type OBMsg struct {
	Kind      OBMsgKind `json:"kind"`
	SpawnN    int       `json:"spawn_n"`
	WorkItem  string    `json:"work_item"`
	Reason    string    `json:"reason"`
	Detail    string    `json:"detail,omitempty"`
	SessionFP string    `json:"session_fp,omitempty"`
}

type RTMsgKind string

const (
	RTStarted   RTMsgKind = "wi_started"
	RTRecovered RTMsgKind = "wi_recovered"
	RTFinished  RTMsgKind = "wi_finished"
)

type OBMsgKind string

const (
	OBNeedsRecovery OBMsgKind = "wi_needs_recovery"
	OBSuperseded    OBMsgKind = "wi_superseded"
)

const (
	RecoverDeath         = "agent_death"
	RecoverDriverStalled = "driver_stalled"
)

const (
	FinishWrapped = "wrapped"
	FinishFailed  = "failed"
	FinishBlocked = "blocked"
)

const (
	FinishPaused     = "paused"
	FinishSuperseded = "superseded"
)

const PushTimeout = 60 * 1e9

const (
	JobEndPending = "end_pending"
)

type EventEntry struct {
	At   string          `json:"at"`
	Kind string          `json:"kind"`
	WI   string          `json:"work_item,omitempty"`
	Body json.RawMessage `json:"body,omitempty"`
	Seq  int64           `json:"seq,omitempty"`
}

const (
	HeartbeatModeAuto   = "auto"
	HeartbeatModeManual = "manual"
)

const ProfileHeader = "X-PF-Profile"

const (
	CapCells          = "cells-v1"
	CapConfigHostCell = "config-host-cell-v1"
	CapCellLifecycle  = "cell-lifecycle-v1"
	CapCellMigration  = "cell-migration-v1"
	CapCellRotateKey  = "cell-rotate-key-v1"
)

var Capabilities = []string{CapCells, CapConfigHostCell, CapCellLifecycle, CapCellMigration, CapCellRotateKey}
