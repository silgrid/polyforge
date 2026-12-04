// Command d3dxval is the Go side of the events-log cross-implementation test
// (polyforge#286 dev.29 D3d, gate G4): packages/pf-engine's
// test/observe/events-xval.test.ts builds it with GOWORK=off, feeds it a JSON
// request on stdin — a list of operations on events directories inside the
// test's temp dir — and compares every answer with the TS port's answer to the
// same operation, in both directions (Go writes events/ → TS reads, TS appends
// → Go reads).
//
// The append and read operations run the production package
// (internal/polyforge/observe, the dev.28 writer and reader of events/); the
// kind vocabulary comes from the conformance oracle's frozen copy
// (conformance/go/oracle/observe). JSON a Go type encodes is answered as the
// exact json.Marshal bytes (a string) so the TS side compares bytes; int64s
// are answered as decimal strings. It is deleted with the Go engine it
// exercises (or turned into frozen vectors first).
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"

	oobserve "github.com/silgrid/polyforge/conformance/go/oracle/observe"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/gitops"
	"github.com/silgrid/polyforge/internal/polyforge/observe"
)

type entry struct {
	WI   string  `json:"wi"`
	Kind string  `json:"kind"`
	Body *string `json:"body"` // JSON text; absent = nil body; decoded into an interface{} first
}

type op struct {
	Op      string  `json:"op"`
	Dir     string  `json:"dir"`
	Entries []entry `json:"entries"`
	WI      string  `json:"wi"`
	After   int64   `json:"after,string"`
	// pushfailed: an OversizeRefusal over a GIT-500 push error
	Limit   int64                `json:"limit"`
	Range   string               `json:"range"`
	Blobs   []gitops.RefusedBlob `json:"blobs"`
	Detail  string               `json:"detail"`
	Version int64                `json:"version"`
}

type answer map[string]any

// kinds is the oracle's closed event-kind vocabulary (dev.28), in its
// declaration order.
var kinds = []string{
	oobserve.EvJobStarted, oobserve.EvAgentRecovered, oobserve.EvNeedsRecovery,
	oobserve.EvPublished, oobserve.EvPushFailed, oobserve.EvPushBackpressure,
	oobserve.EvPushPoisonedLocal, oobserve.EvTranscriptMissing, oobserve.EvJobStopped,
	oobserve.EvJobFinished, oobserve.EvSupervisorPaused, oobserve.EvQueueFetchDenied,
	oobserve.EvRetiredEnvIgnored, oobserve.EvSessionSuperseded, oobserve.EvSessionVerifyFailed,
	oobserve.EvSubmitRejected, oobserve.EvSubmitDropped, oobserve.EvDaemonRestarted,
	oobserve.EvModelUnhealthy, oobserve.EvConfigReload, oobserve.EvConfigReloadFailed,
	oobserve.EvUserLaneRefused,
}

func run(o op) (answer, error) {
	switch o.Op {
	case "kinds":
		return answer{"kinds": kinds}, nil
	case "append":
		// One log per op: a reopened log learns each work item's seq from its
		// file (the restart path), exactly as the station does.
		l, err := observe.NewEventLog(o.Dir)
		if err != nil {
			return nil, err
		}
		defer l.Close()
		errs := make([]string, len(o.Entries))
		for i, e := range o.Entries {
			var body any
			if e.Body != nil {
				if err := json.Unmarshal([]byte(*e.Body), &body); err != nil {
					return nil, fmt.Errorf("entry %d body: %w", i, err)
				}
			}
			if body == nil {
				err = l.Append(e.WI, e.Kind, nil)
			} else {
				err = l.Append(e.WI, e.Kind, body)
			}
			if err != nil {
				errs[i] = err.Error()
			}
		}
		return answer{"errors": errs}, nil
	case "pushfailed":
		// the push_failed body exactly as monitor.go onPushResult builds it (monitor.go:954-960)
		var err error = &gitops.OversizeRefusal{Limit: o.Limit, Range: o.Range, Blobs: o.Blobs,
			Push: &api.Error{Code: api.ErrGitInternal, Detail: o.Detail}}
		body := map[string]any{"version": o.Version, "error": err.Error()}
		for k, v := range gitops.PushFailureFacts(err) {
			body[k] = v
		}
		raw, merr := json.Marshal(body)
		if merr != nil {
			return nil, merr
		}
		return answer{"body": string(raw)}, nil
	case "read":
		l, err := observe.NewEventLog(o.Dir)
		if err != nil {
			return nil, err
		}
		defer l.Close()
		es := l.SinceAfter(o.WI, o.After)
		raw, err := json.Marshal(es)
		if err != nil {
			return nil, err
		}
		return answer{"entries": string(raw), "count": len(es), "last_seq": strconv.FormatInt(l.LastSeq(o.WI), 10)}, nil
	}
	return nil, fmt.Errorf("unknown op %q", o.Op)
}

func main() {
	var req struct {
		Ops []op `json:"ops"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "d3dxval: request:", err)
		os.Exit(2)
	}
	out := make([]answer, 0, len(req.Ops))
	for i, o := range req.Ops {
		a, err := run(o)
		if err != nil {
			fmt.Fprintf(os.Stderr, "d3dxval: op %d (%s): %v\n", i, o.Op, err)
			os.Exit(1)
		}
		out = append(out, a)
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"answers": out}); err != nil {
		fmt.Fprintln(os.Stderr, "d3dxval: answer:", err)
		os.Exit(1)
	}
}
