// carries: packages/execution/src/tools/start.ts, packages/execution/src/tools/records.ts, test/gate_turns.mjs
package test

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const w29FirstFindings = "# review\n\nverdict: fail\n\n" +
	"#1 blocking — repos/demo-src: the new branch has no test\n" +
	"#2 non-blocking — repos/demo-src: nit: the helper name is terse\n"

const reviewProcedure = "Review independently. On a later round check every issue the previous round raised against the new heads; read artifacts/review.md, handoff.md and handoffs.jsonl."

func reviewProject(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	d := gateProject(t, inst)
	lane := filepath.Join(d.workspace, ".polyforge", "workflows", vehicleLane)
	w25e2eWrite(t, lane, "LANE.md", `---
format: 1
lane: `+vehicleLane+`
summary: Independent review
steps:
  - {id: fix, run: session, brief: fix.md}
  - {id: review, run: session, brief: review.md, back: [fix]}
---
A blocking finding sends the change through fix and a fresh review.
`)
	w25e2eWrite(t, lane, "fix.md", "Fix the blocking finding and commit.")
	w25e2eWrite(t, lane, "review.md", reviewProcedure)
	return d
}

func w29Read(t *testing.T, dir, cmd string) string {
	t.Helper()
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "run" && e["cmd"] == cmd {
			if e["exit_code"] != float64(0) {
				t.Fatalf("failed review read: %v", e)
			}
			return e["output"].(string)
		}
	}
	t.Fatalf("the scripted read %q never ran", cmd)
	return ""
}

func TestReviewReentryTwoRound(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	const why = "the new branch has no test"
	const judged = "cat handoffs.jsonl"
	const ledger = "cat ledger.jsonl"
	const document = "cat handoff.md"
	const findings = "cat artifacts/review.md"
	second := gatePass()
	second["run"] = []string{findings, document, judged, ledger}
	plan := []map[string]any{
		w222Env("fix"),
		{"do": "envelope", "id": "review", "outcome": "gate_failed", "run": []string{"printf '%s' '" + w29FirstFindings + "' > artifacts/review.md"}, "output": map[string]string{"fail_reason": "---\nverdict: redo\n---\n" + why}},
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{`set -e; cd repos/demo-src; echo 'test the new branch' > test.txt; git add test.txt; git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -qm 'Add missing test'`}},
		second,
	}
	wi := inst.newWI(t, "Recheck the previous findings", plan, nil)
	d := reviewProject(t, inst)
	dir := submitGatePlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	hs := checkGateRun(t, dir, "done", 1, "fix:done", "review:fail", "fix:done", "review:done")
	if got := w29Read(t, dir, findings); got != w29FirstFindings {
		t.Errorf("review read findings %q", got)
	}
	seen := gateRows[gateHandoff](t, w29Read(t, dir, judged))
	if len(seen) != 3 || seen[1].Session != hs[1].Session || seen[2].Session != hs[2].Session {
		t.Fatalf("prior rounds: %+v", seen)
	}
	first, fix := seen[1], seen[2]
	if first.Status != "fail" || first.Header["verdict"] != "redo" || !strings.Contains(first.Body, why) || first.Heads["demo-src"].Head == "" {
		t.Fatalf("judged handoff: %+v", first)
	}
	for repo, h := range first.Heads {
		next := fix.Heads[repo].Head
		if next == "" || next == h.Head || strings.TrimSpace(gitRun(t, filepath.Join(dir, "repos", repo), "rev-parse", "HEAD")) != next {
			t.Errorf("%s: judged %q, fixed %q", repo, h.Head, next)
		}
	}
	checkReviewRework(t, gateRows[gateEntry](t, w29Read(t, dir, ledger)), first, fix, why)
	doc := w29Read(t, dir, document)
	at := strings.Index(doc, fmt.Sprintf("## review@%d fail · %s", first.Round, first.Session))
	after := strings.Index(doc, fmt.Sprintf("## fix@%d done · %s", fix.Round, fix.Session))
	if at < 0 || after <= at || !strings.Contains(doc[at:after], why) {
		t.Errorf("later review read %s", doc)
	}
	prompt := gateRead(t, dir, fmt.Sprintf("logs/fakepi-prompt-%d.txt", hs[3].Round))
	for _, needle := range []string{reviewProcedure, "a fresh review", filepath.Join(dir, "handoff.md")} {
		if !strings.Contains(prompt, needle) {
			t.Errorf("second review missing %q", needle)
		}
	}
	spawns := w159Spawns(t, dir, "fakepi.jsonl")
	if len(spawns) != 4 || spawns[3]["resume"] != false || hs[3].Session == first.Session || spawns[3]["pid"] == spawns[1]["pid"] {
		t.Fatalf("review did not start independently: %+v", spawns)
	}
}

func TestReviewReentrySingleRound(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "No prior findings", []map[string]any{w222Env("fix"), gatePass()}, nil)
	d := reviewProject(t, inst)
	dir := submitGatePlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	hs := checkGateRun(t, dir, "done", 0, "fix:done", "review:done")
	doc := gateRead(t, dir, "handoff.md")
	if strings.Count(doc, "## review@") != 1 || hs[1].Header["verdict"] != "merge" || hs[1].Round != 3 || len(w159Spawns(t, dir, "fakepi.jsonl")) != 2 {
		t.Errorf("unexpected review: %s", doc)
	}
	for _, row := range gateLedger(t, dir) {
		if row.Change.Action == "rework" {
			t.Errorf("spurious rework: %+v", row)
		}
	}
}
