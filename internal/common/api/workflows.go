package api

// Lanes live on the hosts, never in AIHub, which keeps only a work item's pin and
// never parses a lane.

import "regexp"

// A lane installed on the executing host, by content hash, or a workspace-local
// one, which only a host mapping that workspace runs. An older stored pin may
// still say "builtin" or "public": read, never written.
const (
	LaneSourceInstalled = "installed"
	LaneSourceWorkspace = "workspace"
)

var WorkflowNameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

var WorkflowHashRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// LanePin is written once by the work item's first claim and frozen from then on.
// Name equals the work item's bundle_name; Hash is the lane directory's content
// hash. Version is set only on an older public pin.
type LanePin struct {
	Source  string `json:"source"`
	Name    string `json:"name"`
	Version int64  `json:"version,omitempty"`
	Hash    string `json:"hash,omitempty"`
}
