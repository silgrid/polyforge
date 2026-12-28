package api

import "regexp"

const (
	LaneSourceInstalled = "installed"
	LaneSourceWorkspace = "workspace"
)

var WorkflowNameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

var WorkflowHashRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type LanePin struct {
	Source  string `json:"source"`
	Name    string `json:"name"`
	Version int64  `json:"version,omitempty"`
	Hash    string `json:"hash,omitempty"`
}
