// carries: packages/pf-station/src/step/stephandoff.ts, packages/pf-engine/src/stepcall/acceptedreds.ts, packages/pf-engine/src/stepcall/waivers.ts
// carries: packages/pf-engine/src/runtime/core/runtime.ts, workflows/develop/steps/build.md, workflows/_shared/skills/verify.md

package test

// pf355_accepted_reds_e2e_test.go: one owner release of the base's reds
// holds for the whole work item. The develop lane's build finds a red the
// base already carries, parks the work item for the owner's call, and the
// owner releases it; build hands off done on that word with --accepts
// naming the result file. Verification, red on the very same check, cites
// that release (waive --per-owner <build's message> --accepts its result)
// instead of parking again: the lane lands with one owner message, the
// waive names the step it rests on, and the wrap carries who released
// which reds at which step.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF355OneReleaseHoldsForVerification$' -count=1 -v

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

// pf355BaseRed is the check the base's red names, as verification's result
// file names it (`<repo>:<command>`).
const pf355BaseRed = "demo:full-1"

func TestPF355OneReleaseHoldsForVerification(t *testing.T) {
	x, wi, branch := newW374World(t, w374TicketNoStop)
	// the base is red before build starts: main gains a failing check
	baseRed := x.mainMoves(map[string]string{
		".polyforge/verify-scope.conf": "stack=none\nfull_command=sh tests/answer.sh && sh tests/extra.sh\n",
		"tests/extra.sh":               "exit 1\n",
	}, "main: an extra check that is red")
	const question = "the base is red on the full check (tests/extra.sh exit 1), which this change never touched: release it, or have it fixed first?"
	const words = "放行这项基线红"
	reds, _ := json.Marshal(map[string]any{"verdict": "fail", "details": map[string]any{"repo": "demo", "reds": []map[string]any{
		{"command": strings.TrimPrefix(pf355BaseRed, "demo:"), "unit": strings.TrimPrefix(pf355BaseRed, "demo:"), "kind": "command", "class": "undetermined"},
	}}})
	release := buildAction(w374Build("u1 red then green; the base's red released by the owner", x.intent("release", "build")))
	release["intent_file"] = "artifacts/build-intent.json"
	release["accepts"] = []string{"artifacts/build/base-reds/demo.json"}
	x.inst.setPlanFull(t, wi, []map[string]any{
		// build: its close finds the base's red and parks for the owner's call
		{"do": "envelope", "id": "build", "outcome": "incomplete", "world": []string{baseRed},
			"run":     []string{x.planFiles(), "mkdir -p artifacts/build/base-reds && printf '%s' " + shellQuote(string(reds)) + " > artifacts/build/base-reds/demo.json"},
			"blocker": map[string]any{"reason": question, "park": "approval"}},
		// woken by the release: done on the owner's word, the released reds named
		release,
		x.reviewAction("facts"),
		x.syncAction(),
		// verification: red on the same check; it cites build's release
		map[string]any{"do": "envelope", "id": "verification", "outcome": "gate_failed", "no_started_at": true,
			"output":      map[string]any{"verdict": "fail", "fail_reason": "the base's red the owner released at build", "summary": "red, released at build"},
			"run":         []string{w374VerifyLine, x.intent("waive", "build")},
			"intent_file": "artifacts/build-intent.json",
			"accepts":     []string{"artifacts/verify/result.json"}},
		x.publishAction(branch),
		x.mergeAction(),
	}, nil)
	d := startDeliverDaemon(t, x.inst, x.w, wi)
	t.Cleanup(func() {
		if t.Failed() {
			for _, e := range fakeJournal(t, d.capsuleDir(wi)) {
				if strings.HasSuffix(fmt.Sprint(e["type"]), "_failed") {
					t.Logf("fakepi %v", e)
				}
			}
		}
	})

	waitWorkflowStatus(t, d, wi, "blocked", 300*time.Second)
	if x0 := readExecution(t, d.capsuleDir(wi)); x0.CurrentStep != "build" {
		t.Fatalf("the first park must be build's: %+v", x0)
	}
	wakeParked(t, d, wi, words)
	waitWorkflowStatus(t, d, wi, "completed", 240*time.Second)
	x.inst.waitWIStatus(t, wi, "done", 60*time.Second)
	capDir := d.capsuleDir(wi)

	// one owner message for the whole run; verification never parked
	messages := 0
	for _, l := range v26dAsks(t, capDir) {
		if l.Kind == "message" || l.Kind == "reply" {
			messages++
		}
	}
	vs := stepcall.StepHandoffs(w374Ledger(t, capDir), "verification")
	if messages != 1 || len(vs) != 1 || vs[0].Handoff.Status != stepcall.StatusWaive || vs[0].Handoff.AcceptedFrom != "build" {
		t.Fatalf("SYMPTOM: verification must cite build's release, not park again: %d owner messages, verification's hand-offs %+v", messages, vs)
	}
	bs := stepcall.StepHandoffs(w374Ledger(t, capDir), "build")
	if len(bs) != 2 || bs[1].Handoff.Status != stepcall.StatusDone || bs[1].Handoff.PerOwner == "" || vs[0].Handoff.PerOwner != bs[1].Handoff.PerOwner {
		t.Fatalf("build's done must rest on the owner's release that verification cites: build %+v, verification %+v", bs, vs)
	}
	fmt.Println("PASS A1 build's release holds for verification: one owner message, no second park")

	// the wrap: the waiver names the step it rests on; the release says who, where and on which words
	got, err := x.inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("read the work item: %v", err)
	}
	ws, _ := got.Attrs["waivers"].([]any)
	rs, _ := got.Attrs["released_reds"].([]any)
	if len(ws) != 1 || ws[0].(map[string]any)["accepted_from"] != "build" || ws[0].(map[string]any)["gate"] != "verification" {
		t.Fatalf("attrs.waivers must name verification's waiver resting on build's release: %v", got.Attrs["waivers"])
	}
	r0, _ := rs[0].(map[string]any)
	if len(rs) != 1 || r0["step"] != "build" || r0["owner_words"] != words || r0["owner_message_at"] != bs[1].Handoff.PerOwner ||
		!strings.Contains(fmt.Sprint(r0["reds"]), pf355BaseRed) {
		t.Fatalf("attrs.released_reds must say who released which reds at which step: %v", got.Attrs["released_reds"])
	}
	fmt.Println("PASS A2 the wrap carries the release (build, the owner's words, the reds) and the waiver resting on it")
}
