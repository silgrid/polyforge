// carries: test/w224_summarize_lane_acceptance_test.go
package test

// w224_summarize_lane_acceptance_test.go: the polyforge#224 acceptance
// suite — the demand-gated transcript-delta watch summarize lane,
// authored against the SPEC (the capsule's artifacts/e2e-scenarios.md
// mirrors spec.md's Acceptance criteria and Scenario blocks) BEFORE the
// implementation lands, through the project's real e2e surfaces only:
// the pf/aihub/fakepi binaries, the `pf` CLI (the watch snapshot's
// --once --json face the panel reads), the daemon's UDS route, the
// workspace `.polyforge.yaml`, real git and the real filesystem — never
// implementation internals.
//
// Suite posture (artifacts/e2e-scenarios.md maps every scenario to its
// criteria): every new-behavior bar is RED on the pre-implementation
// tree — an assertion-level red (a submit refusal, an exit code, a
// missing JSON field), never a build red: this file compiles and vets
// against the tree as it stands today. The bars must go green when the
// change lands the spec.
//
// The dispatch fixture: the fake harness binary's one-shot summarize
// persona (test/fakepi/claude.go runOneShotSummarize — argv[1] == "-p"
// with no step identity and no session flag). The spec pins the dispatch
// as `pi -p --model <m>` / `claude -p <ctx> --model <m>` with the prompt
// on stdin, its config picked "the same way the step spawn picks it" —
// the persona's discriminator IS that bar: the dispatch must run the
// daemon's configured harness binary with the spec'd one-shot argv, or
// the persona never answers and the bars stay red.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// w224Yaml writes the workspace's `.polyforge.yaml` with the given
// top-level body (e.g. the root summarize key, polyforge#242).
func w224Yaml(t *testing.T, ws, content string) {
	t.Helper()
	body := "# w224: the workspace yaml under test\n" + content
	if err := os.WriteFile(filepath.Join(ws, ".polyforge.yaml"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// w224Summarize writes the daemon's own cli.toml — the harness mapping
// plus a [summarize] table naming models (none = no table: the lane is
// off) — the summarize lane's only source. Before the
// daemon starts it points the daemon at that file (a later --config flag
// wins); on a running daemon it runs `pf config reload`, the step a hand
// edit needs before the daemon serves it.
func w224Summarize(t *testing.T, d *v1Daemon, models ...string) {
	t.Helper()
	path := filepath.Join(filepath.Dir(d.logPath), "w224-cli.toml")
	body := "# w224: the daemon's cli.toml under test\n\n[workspace.\"" + d.workspace + "\"]\nprojects = [\"" + v1Project + "\"]\n"
	if len(models) > 0 {
		body += "\n[summarize]\nmodels = [\"" + strings.Join(models, "\", \"") + "\"]\n"
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	pinned := false
	for i := 0; i+1 < len(d.extraArgs); i++ {
		if d.extraArgs[i] == "--config" && d.extraArgs[i+1] == path {
			pinned = true
		}
	}
	if !pinned {
		d.extraArgs = append(d.extraArgs, "--config", path)
	}
	if d.cmd != nil {
		// the engine's reload route (dev.29 drops `pf config reload`, cut-list M5)
		engineReloadOK(t, d.sock, "")
	}
}

// w224NewWI files one vehicle-lane (micro) execution ticket and scripts its agent
// with the plan function's actions (the plan may name the WI — the Run
// commands do).
func w224NewWI(t *testing.T, inst *v1Install, goal string, plan func(wi string) []map[string]any) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	inst.setPlan(t, wi.ID, plan(wi.ID))
	return wi.ID
}

// ---------------------------------------------------------------------------
// Scenario 1 — The panel's marked poll arms the lane.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scenario 2 — A failed call walks to the next candidate.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scenario 3 — The summarize key validates.
// ---------------------------------------------------------------------------

// TestW224SummarizeKeyValidates pins the model source: a claim under a
// cli.toml carrying the [summarize] models validates
// (the WI runs), a WI claimed with no such key has the lane silently off
// (a marked request makes zero calls, no error in any face), `pf doctor` reports no refusal and no new row for the
// summarize key, and any other unknown per-step id is stale
// it refuses nothing, and the doctor's workspace yaml row
// warns naming it.
func TestW224SummarizeKeyValidates(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	w224Summarize(t, d, "pi:e2e-w224-good")
	d.start()

	// The summarize key validates: the submit and the claim pass, the
	// step runs.
	wi1 := w224NewWI(t, inst, "w224: the summarize key validates", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 45000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi1)
	waitStepStatus(t, d, wi1, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi1) })

	// Unconfigured is silently off: cli.toml loses the [summarize] table
	// (reloaded), the next claim runs fine, and the marked request on that
	// WI makes zero calls and no error anywhere.
	w224Summarize(t, d)
	wi2 := w224NewWI(t, inst, "w224: unconfigured is silently off", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 45000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi2)
	waitStepStatus(t, d, wi2, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi2) })
	// The marked request exists only in the Go pf: dev.29 deletes the
	// summarize lane and `pf watch --demand` (cut-list D4, allowed
	// difference C6-W1), whose [summarize] keys it still accepts.

	// The list is read live (polyforge#33 superseded the claim-time
	// freeze this scenario once pinned): cli.toml gaining the table back
	// (reloaded) is the lane's source from the next request on —
	// TestW33SummarizeLaneReadsLive pins that with real calls.
	w224Summarize(t, d, "pi:e2e-w224-good")

	// `pf doctor` gains no row and no refusal for the summarize key: with
	// the key present and valid, the doctor output mentions no summarize
	// refusal at all.
	cfgPath := filepath.Join(t.TempDir(), "w224-doctor.toml")
	w113ConfigFile(t, cfgPath, inst.url, inst.adminKey, d.sock, []w113WS{{key: d.workspace, projects: []string{"e2e"}}})
	docOut, _ := w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if strings.Contains(docOut, "summarize") {
		t.Fatalf("pf doctor reports the summarize key (a refusal or a new row): %s", docOut)
	}

	// Any other unknown id is stale: no refusal, the
	// doctor's workspace yaml row warns naming it.
	w224Yaml(t, d.workspace, "steps:\n  e2e:\n    w224nope:\n      models: [pi:e2e-w224-good]\n")
	docOut, _ = w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if !strings.Contains(docOut, "steps.e2e.w224nope") || !strings.Contains(docOut, "stale key") {
		t.Fatalf("the doctor does not warn about the stale per-step id: %s", docOut)
	}
}

// ---------------------------------------------------------------------------
// Scenario 4 — A restart re-arms fresh.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scenario 5 — A call in flight does not stall the snapshot.
// ---------------------------------------------------------------------------
