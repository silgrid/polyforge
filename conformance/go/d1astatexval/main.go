// Command d1astatexval is the Go side of the runtime on-disk state
// cross-implementation test (polyforge#286 dev.29 D1a, gate G4):
// packages/pf-engine's test/runtime-state/xval.test.ts builds it
// (GOWORK=off), feeds it one JSON request on stdin and compares its answer
// and the files it leaves with the TS port's, in both directions (Go
// writes → TS reads and rewrites; TS writes → Go reads).
//
// It drives only the exported API of internal/polyforge/runtime, so every
// byte it writes comes from the runtime's own writers and every value it
// answers from the runtime's own readers:
//
//   - restart: New → Close → Restart → List → ManualModels →
//     PendingStepOverrides → Persist. The actors are refused (Close
//     first), so nothing reconciles: Restart's loadState/jobFromRecord
//     read runtime-state.json and claiming.json
//     (a settled journal entry is cleared — Go rewrites claiming.json),
//     and Persist's record/MarshalIndent/atomicfile write
//     runtime-state.json back;
//   - claim: Start against a scripted hub. claim_lost answers the claim
//     with a transport error, so the journal entry stays (noteClaiming's
//     claiming.json); claim_blocked answers it, so claimPlaceholder saves
//     the manual model list (manual-models.json) before the scene fails
//     for want of a capsule remote and the claim ends blocked;
//   - override: ApplyStepOverride on a work item no job holds (the
//     daemon-local pending-step-overrides.json), then
//     PendingStepOverrides;
//   - merge / params: MergedStepOverrides and StepParamsOfAttrs vectors.
//
// It is deleted with the Go engine it exercises.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/mapping"
	"github.com/silgrid/polyforge/internal/polyforge/runtime"
	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

type request struct {
	Op      string `json:"op"`
	DataDir string `json:"data_dir"`
	// claim
	WI          string   `json:"wi"`
	Project     string   `json:"project"`
	Workspace   string   `json:"workspace"`
	Models      []string `json:"models"`
	ClaimAnswer string   `json:"claim_answer"` // "lost" | "ok"
	// restart
	ManualFor  []string `json:"manual_for"`
	PendingFor []string `json:"pending_for"`
	// override
	Changes []overrideChange `json:"changes"`
	// merge
	Merges []mergeCase `json:"merges"`
	// params
	Attrs []map[string]any `json:"attrs"`
}

type overrideChange struct {
	WI          string                  `json:"wi"`
	Step        string                  `json:"step"`
	Operator    string                  `json:"operator"`
	Models      []string                `json:"models"`
	ClearModels bool                    `json:"clear_models"`
	Skip        *bool                   `json:"skip"`
	Param       *protocol.OverrideParam `json:"param"`
	ClearParam  string                  `json:"clear_param"`
	Tier        string                  `json:"tier"`
	ClearTier   bool                    `json:"clear_tier"`
	SealedDir   string                  `json:"sealed_dir"`
}

type mergeCase struct {
	Overlay capsule.StepOverrides            `json:"overlay"`
	Pending map[string]*capsule.StepOverride `json:"pending"`
}

// jobView is runtime.JobInfo as the test compares it (Agent is never live
// here; Git carries the gitops fields the record restores).
type jobView struct {
	WorkItem           string           `json:"work_item"`
	Project            string           `json:"project"`
	Slug               string           `json:"slug"`
	SessionFingerprint string           `json:"session_fingerprint"`
	State              string           `json:"state"`
	StopReason         string           `json:"stop_reason"`
	CapsuleDir         string           `json:"capsule_dir"`
	GitWorkItemID      string           `json:"git_work_item_id"`
	GitCapsuleDir      string           `json:"git_capsule_dir"`
	GitDir             string           `json:"git_dir"`
	RemoteURL          string           `json:"remote_url"`
	Username           string           `json:"username"`
	Secret             string           `json:"secret"`
	SessionID          string           `json:"session_id"`
	SpawnN             int              `json:"spawn_n"`
	Transcript         string           `json:"transcript"`
	BundleName         string           `json:"bundle_name"`
	AgentPID           int              `json:"agent_pid"`
	AgentStartedAt     string           `json:"agent_started_at"`
	Origin             *protocol.Origin `json:"origin"`
	AwaitingOwner      bool             `json:"awaiting_owner"`
	PauseSettled       bool             `json:"pause_settled"`
}

func view(i runtime.JobInfo) jobView {
	return jobView{
		WorkItem: i.WorkItem, Project: i.Project, Slug: i.Slug, SessionFingerprint: i.SessionFingerprint,
		State: string(i.State), StopReason: i.StopReason, CapsuleDir: i.CapsuleDir,
		GitWorkItemID: i.Git.WorkItemID, GitCapsuleDir: i.Git.CapsuleDir, GitDir: i.Git.GitDir,
		RemoteURL: i.Git.RemoteURL, Username: i.Git.Username, Secret: i.Git.Secret,
		SessionID: i.SessionID, SpawnN: i.SpawnN, Transcript: i.Transcript, BundleName: i.BundleName,
		AgentPID: i.AgentPID, AgentStartedAt: i.AgentStartedAt, Origin: i.Origin,
		AwaitingOwner: i.AwaitingOwner, PauseSettled: i.PauseSettled,
	}
}

// hub is the scripted aihub: a probe answers the work item, a claim is
// lost or answered, a session end is taken; nothing else is expected.
type hub struct {
	wi, project, answer string
	ends                []api.SessionEndRequest
}

func (h *hub) SessionClaim(req api.SessionClaimRequest) (*api.SessionClaimResponse, error) {
	if h.answer != "ok" {
		return nil, errors.New("connection reset by peer (scripted transport loss)")
	}
	return &api.SessionClaimResponse{
		Claim:    api.SessionClaim{WorkItemID: req.WorkItemID, SessionFingerprint: api.SessionFingerprint(req.SessionID), MachineID: req.MachineID, ClaimedAt: "2026-12-04T00:00:00Z"},
		WorkItem: api.WorkItem{ID: h.wi, ProjectName: h.project, Slug: h.project + "#1", Goal: "xval"},
	}, nil
}

func (h *hub) SessionAttach(string, api.SessionAttachRequest) (*api.SessionClaimResponse, error) {
	return nil, errors.New("d1astatexval: unexpected attach")
}

func (h *hub) SessionVerify(wi, sessionID string) (*api.SessionVerifyResponse, error) {
	return &api.SessionVerifyResponse{WorkItemID: wi, Matches: false, Status: "queued"}, nil
}

func (h *hub) SessionEnd(_ string, req api.SessionEndRequest) error {
	h.ends = append(h.ends, req)
	return nil
}

func (h *hub) GetWorkItem(string) (*api.WorkItem, error) {
	return &api.WorkItem{ID: h.wi, ProjectName: h.project, Slug: h.project + "#1", Goal: "xval"}, nil
}

func (h *hub) ListChildren(string) ([]api.WorkItem, error) { return nil, nil }

func (h *hub) WriteAttrs(string, api.AttrsWriteRequest) (*api.WorkItem, error) {
	return nil, errors.New("d1astatexval: unexpected attrs write")
}

func newRuntime(req request, h runtime.Aihub) (*runtime.Runtime, error) {
	cfg := runtime.Config{MachineID: "m-xval", DataDir: req.DataDir}
	if req.Workspace != "" {
		plan, err := mapping.Build([]mapping.Entry{{Workspace: req.Workspace, Projects: []string{req.Project}}})
		if err != nil {
			return nil, err
		}
		cfg.Mapping = plan
	}
	return runtime.New(cfg, h, nil, supervise.NewQueue[protocol.RTMsg](), supervise.NewQueue[protocol.OBMsg]()), nil
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func run(req request) (map[string]any, error) {
	switch req.Op {
	case "restart":
		r, err := newRuntime(req, &hub{})
		if err != nil {
			return nil, err
		}
		r.Close()
		if err := r.Restart(context.Background()); err != nil {
			return map[string]any{"restart_err": err.Error()}, nil
		}
		jobs := []jobView{}
		for _, i := range r.List() {
			jobs = append(jobs, view(i))
		}
		manual := map[string][]string{}
		for _, wi := range req.ManualFor {
			manual[wi] = r.ManualModels(wi)
		}
		pending := map[string]map[string]*capsule.StepOverride{}
		for _, wi := range req.PendingFor {
			pending[wi] = r.PendingStepOverrides(wi)
		}
		perr := r.Persist()
		return map[string]any{"jobs": jobs, "manual": manual, "pending": pending, "persist_err": errText(perr)}, nil
	case "claim":
		if err := os.MkdirAll(req.Workspace, 0o755); err != nil {
			return nil, err
		}
		h := &hub{wi: req.WI, project: req.Project, answer: req.ClaimAnswer}
		r, err := newRuntime(req, h)
		if err != nil {
			return nil, err
		}
		defer r.Close()
		serr := r.Start(context.Background(), req.WI, runtime.StartOpts{Models: req.Models})
		ends := []string{}
		for _, e := range h.ends {
			ends = append(ends, e.Status)
		}
		return map[string]any{"start_err": errText(serr), "ends": ends}, nil
	case "override":
		r, err := newRuntime(req, &hub{})
		if err != nil {
			return nil, err
		}
		defer r.Close()
		outs := []map[string]any{}
		for _, c := range req.Changes {
			out, oerr := r.ApplyStepOverride(context.Background(), c.WI, runtime.OverrideChange{
				Step: c.Step, Operator: c.Operator, Models: c.Models, ClearModels: c.ClearModels, Skip: c.Skip,
				Param: c.Param, ClearParam: c.ClearParam, Tier: c.Tier, ClearTier: c.ClearTier, SealedDir: c.SealedDir,
			})
			outs = append(outs, map[string]any{
				"posture": out.Posture, "changed": out.Changed, "published": out.Published, "note": out.Note,
				"entry": out.Entry, "err": errText(oerr), "pending": r.PendingStepOverrides(c.WI),
			})
		}
		return map[string]any{"outcomes": outs}, nil
	case "merge":
		outs := []map[string]any{}
		for _, m := range req.Merges {
			merged, applied := runtime.MergedStepOverrides(m.Overlay, m.Pending)
			ap := map[string]map[string]bool{}
			for id, a := range applied {
				ap[id] = map[string]bool{"models": a.Models, "tier": a.Tier, "skip": a.Skip, "params": a.Params}
			}
			outs = append(outs, map[string]any{"merged": merged, "applied": ap})
		}
		return map[string]any{"merges": outs}, nil
	case "params":
		outs := []any{}
		for _, a := range req.Attrs {
			outs = append(outs, runtime.StepParamsOfAttrs(a))
		}
		return map[string]any{"params": outs}, nil
	}
	return nil, fmt.Errorf("d1astatexval: unknown op %q", req.Op)
}

func main() {
	var req request
	dec := json.NewDecoder(os.Stdin)
	dec.UseNumber()
	if err := dec.Decode(&req); err != nil {
		fmt.Fprintln(os.Stderr, "d1astatexval: request:", err)
		os.Exit(2)
	}
	if req.DataDir != "" && !filepath.IsAbs(req.DataDir) {
		fmt.Fprintln(os.Stderr, "d1astatexval: data_dir must be absolute")
		os.Exit(2)
	}
	out, err := run(req)
	if err != nil {
		fmt.Fprintln(os.Stderr, "d1astatexval:", strings.TrimSpace(err.Error()))
		os.Exit(1)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		os.Exit(1)
	}
}
