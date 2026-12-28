package api

import "encoding/json"

const RunSummarySchema = "pf-run-summary/1"

const RunSummaryMaxBytes = 64 << 10

// Nonce makes a retry's signed bytes distinct, so it is not refused as a replay.
type RunSummaryWrite struct {
	Summary json.RawMessage `json:"summary"`
	Nonce   string          `json:"nonce,omitempty"`
}

type RunSummaryRecord struct {
	ID         string `json:"id"`
	WorkItemID string `json:"work_item_id"`
	CapsuleID  string `json:"capsule_id"`
	Outcome    string `json:"outcome"`
	WrittenAt  string `json:"written_at"`
	Created    bool   `json:"created"`
}
