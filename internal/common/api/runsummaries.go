package api

import "encoding/json"

// runsummaries.go: a work item's run summaries on the wire. The holding
// host writes one at every session end that leaves a capsule (done after
// the wrap step, parked, failed); the shape of the summary itself is
// conformance/tables/run-summary.schema.json (pf-run-summary/1).

// RunSummarySchema is the schema tag a stored summary carries.
const RunSummarySchema = "pf-run-summary/1"

// RunSummaryMaxBytes bounds one summary (serialized): over it is CORE-413.
const RunSummaryMaxBytes = 64 << 10

// RunSummaryWrite is the PUT /api/v1/work-items/{id}/run-summary body: the
// summary as the host built it. Nonce makes a repeated write's signed
// bytes distinct, so a retry is not refused as a replay; it is not stored.
type RunSummaryWrite struct {
	Summary json.RawMessage `json:"summary"`
	Nonce   string          `json:"nonce,omitempty"`
}

// RunSummaryRecord answers a write: the stored row's identity and whether
// this write created it (false: it replaced the summary of the same work
// item, session and outcome).
type RunSummaryRecord struct {
	ID         string `json:"id"`
	WorkItemID string `json:"work_item_id"`
	CapsuleID  string `json:"capsule_id"`
	Outcome    string `json:"outcome"`
	WrittenAt  string `json:"written_at"`
	Created    bool   `json:"created"`
}
