package api

import "encoding/json"

// The holding host writes a run summary at every session end that leaves a capsule
// (done after the wrap step, parked, failed); its shape is
// conformance/tables/run-summary.schema.json.

const RunSummarySchema = "pf-run-summary/1"

// RunSummaryMaxBytes bounds one serialized summary: over it is CORE-413.
const RunSummaryMaxBytes = 64 << 10

// RunSummaryWrite: Nonce makes a retry's signed bytes distinct, so it is not
// refused as a replay; it is not stored.
type RunSummaryWrite struct {
	Summary json.RawMessage `json:"summary"`
	Nonce   string          `json:"nonce,omitempty"`
}

// RunSummaryRecord: Created is false when the write replaced the summary of the same work item, session and outcome.
type RunSummaryRecord struct {
	ID         string `json:"id"`
	WorkItemID string `json:"work_item_id"`
	CapsuleID  string `json:"capsule_id"`
	Outcome    string `json:"outcome"`
	WrittenAt  string `json:"written_at"`
	Created    bool   `json:"created"`
}
