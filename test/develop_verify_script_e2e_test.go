// carries: workflows/develop/LANE.md, workflows/develop/scripts/verify.ts, workflows/develop/steps/diagnose.md, packages/execution/src/tools/plan.ts
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

var developProjectSteps = []string{
	"build", "review", "sync:tool", "verify", "diagnose:onfail", "publish:tool", "merge:tool",
}

func newDevelopWI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    v1Project,
		Goal:       goal,
		Content:    strPtr(v1AcceptanceContent),
		BundleName: strPtr("develop"),
		Attrs:      nil,
	})
	if err != nil {
		t.Fatalf("create develop work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create develop work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	return wi.ID
}

func developReviewDone() map[string]any {
	return map[string]any{
		"do":      "envelope",
		"id":      "review",
		"outcome": "completed",
		"run":     []string{"echo reviewed > artifacts/review.md"},
		"output":  map[string]any{"summary": "---\nverdict: merge\n---\nreview passed"},
	}
}

func developBuildStep(cmds ...string) map[string]any {
	base := []string{
		"mkdir -p artifacts/build && echo plan > artifacts/plan.md && echo '[{\"id\":\"u1\"}]' > artifacts/build/units.json && echo '{}' > artifacts/build/change-analysis.json",
	}
	base = append(base, cmds...)
	base = append(base, "pf step run --repo demo-src --label fast -- true")
	return map[string]any{
		"do":      "envelope",
		"id":      "build",
		"outcome": "completed",
		"run":     base,
	}
}

func seedDevelopConf(t *testing.T, forge *butlerLoopForge, conf string) {
	t.Helper()
	seed := t.TempDir()
	gitRun(t, "", "clone", "-q", forge.bare, seed)
	if err := os.MkdirAll(filepath.Join(seed, ".polyforge"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seed, ".polyforge", "verify-scope.conf"), []byte(conf), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, seed, "add", "-A")
	gitRun(t, seed, "commit", "-q", "-m", "add verify conf")
	gitRun(t, seed, "push", "-q", "origin", "HEAD:refs/heads/main")
}

func TestDevelopVerifyScriptPassesWithoutAIAndLands(t *testing.T) {
	forge := butlerLoopNewForge(t, "demo-src")
	seedDevelopConf(t, forge, "stack=none\ncheck=quick|fast|test -f ok.txt\n")
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forge.bare}})
	wi := newDevelopWI(t, inst, "develop verify script passes without AI session")
	commitOK := "cd repos/demo-src && echo ok > ok.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'add ok'"
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"build":  {developBuildStep(commitOK)},
		"review": {developReviewDone()},
	}, developProjectSteps...)
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi, forge.daemonEnv())

	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	onlyTicketButlers(t, d, wi)

	ledger := butlerLoopLedger(t, dir)
	butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
		"opened",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=done", "next:publish",
		"toolstart:publish", "tooldone:publish=published", "next:merge",
		"toolstart:merge", "tooldone:merge=merged",
		"done:",
	})

	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "by_step" && (row["step"] == "verify" || row["step"] == "diagnose") {
			t.Fatalf("unexpected AI session for %v: %+v", row["step"], row)
		}
	}
	report, err := os.ReadFile(filepath.Join(dir, "artifacts", "verify", "report.md"))
	if err != nil {
		t.Fatalf("read verify report: %v", err)
	}
	if !strings.Contains(string(report), "| demo-src | quick | 通过 |") {
		t.Fatalf("verify report missing green row:\n%s", report)
	}
	var planLight []butlerLoopEvidence
	for _, row := range butlerLoopEvidenceRows(t, dir) {
		if row.Step == "verify" && row.Label == "plan-light" {
			planLight = append(planLight, row)
		}
	}
	if len(planLight) != 1 || planLight[0].Exit != 0 {
		t.Fatalf("expected one passing plan-light evidence row, got %+v", planLight)
	}
	second := strings.TrimSpace(forge.git(t, "rev-parse", "main^2"))
	if verified := planLight[0].Heads["demo-src"].Head; second != verified {
		t.Fatalf("merged head %s != verified head %s", second, verified)
	}
}

func TestDevelopVerifyFailureDispatchesDiagnoseAndReworksBuild(t *testing.T) {
	forge := butlerLoopNewForge(t, "demo-src")
	seedDevelopConf(t, forge, "stack=none\ncheck=quick|fast|test -f fixed.txt\n")
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forge.bare}})
	wi := newDevelopWI(t, inst, "develop verify failure dispatches diagnose and reworks build")
	commitBroken := "cd repos/demo-src && echo broken > broken.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'broken change'"
	commitFixed := "cd repos/demo-src && echo fixed > fixed.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'fix check'"
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"build":  {developBuildStep(commitBroken), developBuildStep(commitFixed)},
		"review": {developReviewDone(), developReviewDone()},
		"diagnose": {{
			"do":      "envelope",
			"id":      "diagnose",
			"outcome": "fail",
			"run":     []string{"test -f artifacts/verify/report.md"},
			"output":  map[string]any{"back": "build", "fail_reason": "fixed.txt is missing"},
		}},
	}, developProjectSteps...)
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi, forge.daemonEnv())

	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	onlyTicketButlers(t, d, wi)

	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{
		"opened",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=fail", "next:diagnose",
		"start:diagnose", "hand:diagnose", "rework:build",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=done", "next:publish",
		"toolstart:publish", "tooldone:publish=published", "next:merge",
		"toolstart:merge", "tooldone:merge=merged",
		"done:",
	})
	if run := butlerLoopRunState(t, dir); run.Status != "done" || run.Rework != 1 {
		t.Fatalf("final run: %+v", run)
	}
	diagnosed := false
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "by_step" && row["step"] == "diagnose" {
			diagnosed = true
		}
	}
	if !diagnosed {
		t.Fatal("diagnose AI session was not dispatched on verify failure")
	}
}

func TestDevelopVerifyFlakyRerunsOnceAndSecondFlakeFails(t *testing.T) {
	stateDir := t.TempDir()
	counterOnce := filepath.Join(stateDir, "once.count")
	forgeOnce := butlerLoopNewForge(t, "demo-src")
	onceCmd := `n=$(cat "` + counterOnce + `" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "` + counterOnce + `"; [ "$n" -ge 2 ]`
	seedDevelopConf(t, forgeOnce, "stack=none\ncheck=flaky|fast|"+onceCmd+"\n")
	instOnce := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forgeOnce.bare}})
	wiOnce := newDevelopWI(t, instOnce, "develop verify reruns a flaky check once and lands")
	commitWork := "cd repos/demo-src && echo work >> work.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'work'"
	butlerLoopPlan(t, instOnce, wiOnce, map[string][]map[string]any{
		"build":  {developBuildStep(commitWork)},
		"review": {developReviewDone()},
	}, developProjectSteps...)
	t.Cleanup(func() { killOrphans(wiOnce) })
	_, dirOnce := butlerLoopStart(t, instOnce, wiOnce, forgeOnce.daemonEnv())
	instOnce.waitWIStatus(t, wiOnce, "done", 240*time.Second)

	reportOnce, err := os.ReadFile(filepath.Join(dirOnce, "artifacts", "verify", "report.md"))
	if err != nil {
		t.Fatalf("read flaky-once report: %v", err)
	}
	if !strings.Contains(string(reportOnce), "| demo-src | flaky | 偶发 |") {
		t.Fatalf("report did not mark flaky pass:\n%s", reportOnce)
	}
	for _, row := range fakeJournal(t, dirOnce) {
		if row["type"] == "by_step" && row["step"] == "diagnose" {
			t.Fatalf("diagnose should not run after single flaky pass: %+v", row)
		}
	}

	counterTwice := filepath.Join(stateDir, "twice.count")
	forgeTwice := butlerLoopNewForge(t, "demo-src")
	twiceCmd := `[ -f stable.txt ] && exit 0; n=$(cat "` + counterTwice + `" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "` + counterTwice + `"; [ $((n % 2)) -eq 0 ]`
	seedDevelopConf(t, forgeTwice, "stack=none\ncheck=flaky|fast|"+twiceCmd+"\ncheck=other|fast|test -f other.txt\n")
	instTwice := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forgeTwice.bare}})
	wiTwice := newDevelopWI(t, instTwice, "develop verify treats second flake on same ticket as real red")
	commitOther := "cd repos/demo-src && echo other > other.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'fix other'"
	commitStable := "cd repos/demo-src && echo stable > stable.txt && git add -A && " +
		"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'stabilize flaky'"
	butlerLoopPlan(t, instTwice, wiTwice, map[string][]map[string]any{
		"build":  {developBuildStep(commitWork), developBuildStep(commitOther), developBuildStep(commitStable)},
		"review": {developReviewDone(), developReviewDone(), developReviewDone()},
		"diagnose": {
			{
				"do":      "envelope",
				"id":      "diagnose",
				"outcome": "fail",
				"output":  map[string]any{"back": "build", "fail_reason": "other.txt missing"},
			},
			{
				"do":      "envelope",
				"id":      "diagnose",
				"outcome": "fail",
				"run":     []string{"grep -q '本票已偶发过一次' artifacts/verify/report.md"},
				"output":  map[string]any{"back": "build", "fail_reason": "flaky failed a second time on this ticket"},
			},
		},
	}, developProjectSteps...)
	t.Cleanup(func() { killOrphans(wiTwice) })
	_, dirTwice := butlerLoopStart(t, instTwice, wiTwice, forgeTwice.daemonEnv())
	instTwice.waitWIStatus(t, wiTwice, "done", 240*time.Second)

	countRaw, err := os.ReadFile(counterTwice)
	if err != nil {
		t.Fatalf("read twice counter: %v", err)
	}
	if strings.TrimSpace(string(countRaw)) != "3" {
		t.Fatalf("second flake should fail without rerunning (expected count 3, got %q)", strings.TrimSpace(string(countRaw)))
	}
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dirTwice)), []string{
		"opened",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=fail", "next:diagnose",
		"start:diagnose", "hand:diagnose", "rework:build",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=fail", "next:diagnose",
		"start:diagnose", "hand:diagnose", "rework:build",
		"start:build", "hand:build", "next:review",
		"start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:verify",
		"toolstart:verify", "tooldone:script=done", "next:publish",
		"toolstart:publish", "tooldone:publish=published", "next:merge",
		"toolstart:merge", "tooldone:merge=merged",
		"done:",
	})
}
