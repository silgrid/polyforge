//go:build e4xval

// Command e4xval is the Go side of the submit-queue and daemon-state
// cross-implementation test (polyforge#286 dev.29 E4, gate G4):
// packages/pf-station's test/resources/xval.test.ts builds it with
// `GOWORK=off go build -tags e4xval -overlay <overlay.json>`, where the
// overlay maps daemon_export.go.in into internal/polyforge/daemon as
// zz_e4xval_export.go. Every byte it writes comes from the daemon's own
// writers (jobQueue.Enqueue/Settle/Restore → persistQueue,
// persistDaemonState) and every value it answers from its own readers
// (loadPersistedQueue, replaySubmitQueue, loadDaemonState).
//
// It reads one request on stdin — a data dir, a cap, and steps run in
// order against one minimal Daemon — and answers one result per step.
// The build tag keeps it out of every normal build (without the overlay
// the daemon exports it calls do not exist). It is deleted with the Go
// daemon it exercises.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/silgrid/polyforge/internal/polyforge/daemon"
)

type step struct {
	Op    string          `json:"op"`
	Entry json.RawMessage `json:"entry,omitempty"`
	WI    string          `json:"wi,omitempty"`
	Auto  bool            `json:"auto,omitempty"`
	// origin_identity: the remotes to normalize
	Inputs []string `json:"inputs,omitempty"`
}

type request struct {
	DataDir string `json:"data_dir"`
	Max     int    `json:"max"`
	Steps   []step `json:"steps"`
}

type result struct {
	Op      string            `json:"op"`
	Err     string            `json:"err,omitempty"`
	Entries []daemon.E4XEntry `json:"entries,omitempty"`
	Entry   *daemon.E4XEntry  `json:"entry,omitempty"`
	Auto    bool              `json:"auto"`
	Outputs []string          `json:"outputs,omitempty"`
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func main() {
	var req request
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "e4xval: request:", err)
		os.Exit(2)
	}
	if req.Max == 0 {
		req.Max = 4
	}
	d := daemon.E4XDaemon(req.DataDir, req.Max)
	out := make([]result, 0, len(req.Steps))
	for _, s := range req.Steps {
		r := result{Op: s.Op}
		switch s.Op {
		case "set_auto":
			r.Err = errText(daemon.E4XSetAuto(d, s.Auto))
		case "enqueue":
			var e daemon.E4XEntry
			if err := json.Unmarshal(s.Entry, &e); err != nil {
				fmt.Fprintln(os.Stderr, "e4xval: entry:", err)
				os.Exit(2)
			}
			r.Err = errText(daemon.E4XEnqueue(d, e))
		case "take":
			r.Entry = daemon.E4XTake(d)
		case "settle":
			r.Err = errText(daemon.E4XSettle(d, s.WI))
		case "purge_auto":
			var err error
			r.Entries, err = daemon.E4XPurgeAuto(d)
			r.Err = errText(err)
		case "replay":
			daemon.E4XReplay(d)
			r.Entries = daemon.E4XPending(d)
		case "pending":
			r.Entries = daemon.E4XPending(d)
		case "load_queue":
			r.Entries = daemon.E4XLoadQueue(d)
		case "persist_state":
			r.Err = errText(daemon.E4XPersistState(d))
		case "load_state":
			r.Err = errText(daemon.E4XLoadState(d))
		case "origin_identity":
			for _, in := range s.Inputs {
				r.Outputs = append(r.Outputs, daemon.E4XOriginIdentity(in))
			}
		default:
			fmt.Fprintln(os.Stderr, "e4xval: unknown op", s.Op)
			os.Exit(2)
		}
		r.Auto = daemon.E4XAuto(d)
		out = append(out, r)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "e4xval: answer:", err)
		os.Exit(2)
	}
}
