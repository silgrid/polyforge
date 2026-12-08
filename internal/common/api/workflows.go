package api

// workflows.go: a work item's pinned lane (lane_pin) on the work-item
// create and PATCH bodies, on the claim body (the first claim's backfill)
// and on WorkItem. Lanes live on the hosts — installed in each host's
// data directory or in a workspace — and never in AIHub, which keeps only
// the pin beside the work item and never parses a lane.

import "regexp"

// Lane pin sources: a lane of the executing host's installed lanes, by
// content hash, and a workspace-local lane (only a host mapping that
// workspace runs it). Builtin and Public are the sources stored pins of
// earlier releases carry: read, never written.
const (
	LaneSourceInstalled = "installed"
	LaneSourceWorkspace = "workspace"
	LaneSourceBuiltin   = "builtin"
	LaneSourcePublic    = "public"
)

// WorkflowNameRe is a lane's name rule.
var WorkflowNameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

// WorkflowHashRe is a content hash: "sha256:" and 64 lowercase hex digits.
var WorkflowHashRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// LanePin is a work item's pinned lane: written once by its first claim
// (the executing host's lane of that name) and frozen from then on (the
// bundle_name rule). Name equals the work item's bundle_name; Hash is the
// lane directory's content hash. Version is set only on a public pin an
// earlier release stored.
type LanePin struct {
	Source  string `json:"source"`
	Name    string `json:"name"`
	Version int64  `json:"version,omitempty"`
	Hash    string `json:"hash,omitempty"`
}
