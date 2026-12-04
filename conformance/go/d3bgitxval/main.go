// Command d3bgitxval is the Go side of the capsule-git cross-implementation
// test (polyforge#286 dev.29 D3b): packages/pf-engine's
// test/gitops/xval.test.ts builds it (GOWORK=off), feeds it a JSON request
// on stdin — a list of gitops operations on capsules inside the test's temp
// dir — and compares its answers and the repositories it leaves with the TS
// port's, in both directions (Go writes the chain → TS continues → Go reads,
// and the reverse).
//
// It calls only the exported API of internal/polyforge/gitops, plus
// internal/aihub/git's Manager to lay a hub bare repo with the production
// pre-receive hook. Remotes are local paths or file:// URLs only. It is
// deleted with the Go engine it exercises.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"

	aihubgit "github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/polyforge/gitops"
)

// opts is gitops.Opts on the wire.
type opts struct {
	WorkItemID string `json:"wi"`
	CapsuleDir string `json:"capsule"`
	GitDir     string `json:"gitdir"`
	RemoteURL  string `json:"remote"`
	Username   string `json:"user"`
	Secret     string `json:"secret"`
}

// op is one requested operation; the fields an op does not use stay zero.
type op struct {
	Op      string   `json:"op"`
	Opts    opts     `json:"opts"`
	Message string   `json:"message"`
	Data    string   `json:"data"` // mkhub: the hub data dir
	Dir     string   `json:"dir"`
	Name    string   `json:"name"`
	SHA     string   `json:"sha"`
	Src     string   `json:"src"`
	Keep    bool     `json:"keep"`
	ChainOK bool     `json:"chain_ok"`
	Refs    []string `json:"refs"`
	// mkhub: the Manager's blob limits (0 = its defaults, the shipped ones)
	MaxBlob     int64 `json:"max_blob"`
	MaxTaskBlob int64 `json:"max_task_blob"`
}

type event struct {
	Kind string         `json:"kind"`
	Body map[string]any `json:"body"`
}

// result is one operation's answer.
type result struct {
	SHA     string   `json:"sha,omitempty"`
	Pushed  bool     `json:"pushed,omitempty"`
	Dir     string   `json:"dir,omitempty"`
	OK      bool     `json:"ok,omitempty"`
	Want    []string `json:"want,omitempty"`
	Failed  []string `json:"failed,omitempty"`
	Removed []string `json:"removed,omitempty"`
	Err     string   `json:"err,omitempty"`
	Events  []event  `json:"events,omitempty"`
}

// alerts is one CarrierAlerts per work item for the whole request (a job's).
var alerts = map[string]*gitops.CarrierAlerts{}

func build(o opts, events *[]event) gitops.Opts {
	a := alerts[o.WorkItemID]
	if a == nil {
		a = &gitops.CarrierAlerts{}
		alerts[o.WorkItemID] = a
	}
	return gitops.Opts{
		WorkItemID: o.WorkItemID, CapsuleDir: o.CapsuleDir, GitDir: o.GitDir,
		RemoteURL: o.RemoteURL, Username: o.Username, Secret: o.Secret,
		CarrierAlerts: a,
		EventSink: func(kind string, body map[string]any) {
			*events = append(*events, event{Kind: kind, Body: body})
		},
	}
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func run(o op) result {
	ctx := context.Background()
	var events []event
	g := build(o.Opts, &events)
	var r result
	switch o.Op {
	case "mkhub":
		mgr, err := aihubgit.NewManager(o.Data, nil)
		if err == nil {
			if o.MaxBlob > 0 {
				mgr.MaxBlobBytes = o.MaxBlob
			}
			if o.MaxTaskBlob > 0 {
				mgr.MaxTaskBlobBytes = o.MaxTaskBlob
			}
			err = mgr.EnsureBare(o.Opts.WorkItemID)
		}
		if err == nil {
			r.Dir = mgr.RepoDir(o.Opts.WorkItemID)
		}
		r.Err = errText(err)
	case "clone":
		r.Err = errText(gitops.Clone(ctx, g))
	case "commitpush":
		sha, pushed, _, err := gitops.CommitPush(ctx, g, o.Message)
		r.SHA, r.Pushed, r.Err = sha, pushed, errText(err)
	case "head":
		sha, err := gitops.Head(g)
		r.SHA, r.Err = sha, errText(err)
	case "push":
		pushed, err := gitops.Push(g)
		r.Pushed, r.Err = pushed, errText(err)
	case "pushtaskwip":
		gitops.PushTaskWIP(g, o.Keep, o.ChainOK)
	case "snapshot":
		r.Want, r.Failed = gitops.SnapshotTaskRepos(g)
	case "fetchtaskref":
		sha, err := gitops.FetchTaskRef(ctx, g, o.Dir, o.Name)
		r.SHA, r.Err = sha, errText(err)
	case "fetchtaskwip":
		sha, err := gitops.FetchTaskWIP(ctx, g, o.Dir, o.Name)
		r.SHA, r.Err = sha, errText(err)
	case "hascommit":
		r.OK = gitops.HasCommit(g, o.Dir, o.SHA)
	case "adoptcommit":
		r.Err = errText(gitops.AdoptCommit(ctx, g, o.SHA, o.Src))
	case "pushstorerefs":
		r.Err = errText(gitops.PushStoreRefs(ctx, g, o.Src, o.Refs))
	case "clearindexlocks":
		r.Removed = gitops.ClearIndexLocks(o.Opts.WorkItemID, o.Opts.GitDir, o.Opts.CapsuleDir)
	default:
		r.Err = "d3bgitxval: unknown op " + o.Op
	}
	r.Events = events
	return r
}

func main() {
	var req struct {
		Ops []op `json:"ops"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "d3bgitxval:", err)
		os.Exit(2)
	}
	out := struct {
		Results []result `json:"results"`
	}{Results: make([]result, 0, len(req.Ops))}
	for _, o := range req.Ops {
		out.Results = append(out.Results, run(o))
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "d3bgitxval:", err)
		os.Exit(2)
	}
}
