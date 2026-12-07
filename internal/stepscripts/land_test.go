package stepscripts

// land_test.go: land.py (workflows/_shared/scripts) against the fake gh —
// the repair step's branch, one local commit per repo off the pinned head,
// landed under the merge lock: pushed, one PR opened and merged onto the
// repo's target branch matching the pushed head, the pins following the
// fix's merge; a crash between the merge and its record resumed from the
// merged PR; a refused merge kept for the next run; a second repair round
// landed beside the first; nothing to land copying the pins.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// runLand runs land.py over the capsule's batch.json and answers the exit,
// the result and its details.
func runLand(w *gitWorld, out string, extra ...string) (int, *Result, *landDetails, string) {
	t := w.t
	t.Helper()
	batch := filepath.Join(w.capsule, "artifacts", "integrate", "batch.json")
	args := append([]string{"--capsule", w.capsule, "--batch", batch, "--json", "--out", out}, extra...)
	exit, _, errb := invokePy(t, scriptLand, args, withPath(w.env("PF_ROUND=round-r", "PF_WI_ID=wi_batch"), (&fakeHubReads{}).pfDir(t)))
	res := readResult(t, out)
	var d landDetails
	detailsOf(t, res, &d)
	return exit, res, &d, errb
}

// repairPlan writes the repair step's plan file at path.
func repairPlan(t *testing.T, path string, entries ...map[string]any) {
	t.Helper()
	repos := make([]any, 0, len(entries))
	for _, e := range entries {
		repos = append(repos, e)
	}
	raw, err := json.Marshal(map[string]any{"brief_round": 1, "repos": repos})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

// repairBranch stands the repair step's branch in the capsule's clone: one
// commit fixing a stale test off the pinned head, answering its head.
func repairBranch(w *gitWorld, repo, branch, pin, file string) string {
	t := w.t
	d := w.dir(repo)
	gitT(t, d, "fetch", "-q", "origin")
	gitT(t, d, "checkout", "-q", "-B", branch, pin)
	writeFile(t, d, file, "package tests\n\n// the stale expectation the batch fixes in place\n")
	gitT(t, d, "add", "--", file)
	gitT(t, d, "commit", "-q", "-m", "the batch's in-batch repair")
	return w.head(repo)
}

func TestLandCopiesThePinsWhenNothingIsToLand(t *testing.T) {
	w := newGitWorld(t, "app", "lib")
	batch := filepath.Join(w.capsule, "artifacts", "integrate", "batch.json")
	pins := map[string]string{"lib": w.originMain("lib"), "app": w.originMain("app")}
	w.writeBatch(batch, pins)
	out := filepath.Join(w.capsule, "artifacts", "integrate", "land.json")
	exit, res, d, errb := runLand(w, out, "--repair", filepath.Join(w.capsule, "artifacts", "integrate", "repair-plan.json"))
	if exit != 0 || len(d.Fixes) != 0 || strings.Join(d.Gated, ",") != "app,lib" || !strings.Contains(res.Summary, "nothing to land") {
		t.Fatalf("exit %d, %+v\n%s", exit, d, errb)
	}
	for repo, sha := range pins {
		if d.Heads[repo] != sha || res.Heads[repo] != sha {
			t.Fatalf("%s: the pins are copied: %v %v", repo, d.Heads, res.Heads)
		}
	}
	if w.prCount("app") != 0 || d.Plan != filepath.Join(w.capsule, "artifacts", "integrate", landPlanName) {
		t.Fatalf("no PR, the plan beside the result: %d %s", w.prCount("app"), d.Plan)
	}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--capsule", w.capsule}, "--batch <batch.json> is required"},
		{[]string{"--capsule", w.capsule, "--batch", batch + ".missing"}, "no such file"},
		{[]string{"--capsule", w.capsule, "--batch", batch, "x"}, "unexpected arguments"},
	} {
		exit, _, errb := invokePy(t, scriptLand, tc.args, w.env())
		if exit != 2 || !strings.Contains(errb, tc.want) {
			t.Errorf("%v: exit %d, stderr %q (want 2 and %q)", tc.args, exit, errb, tc.want)
		}
	}
	// a malformed repair plan is refused
	plan := filepath.Join(w.capsule, "artifacts", "integrate", "repair-plan.json")
	if err := os.WriteFile(plan, []byte(`{"brief_round": 1, "repos": [{"name": "app"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if exit, _, errb := invokePy(t, scriptLand, []string{"--capsule", w.capsule, "--batch", batch, "--repair", plan}, w.env("PF_WI_ID=wi_batch")); exit != 2 || !strings.Contains(errb, "repair plan") {
		t.Fatalf("a malformed repair plan: exit %d, stderr %q", exit, errb)
	}
}

func TestLandLandsTheBatchRepair(t *testing.T) {
	w := newGitWorld(t, "app", "lib")
	w.land("app", "wi/src", map[string]string{"src.txt": "s\n"}, "")
	batch := filepath.Join(w.capsule, "artifacts", "integrate", "batch.json")
	pin := w.originMain("app")
	w.writeBatch(batch, map[string]string{"app": pin, "lib": w.originMain("lib")})
	branch := "integrate/repair-wi_batch"
	fixHead := repairBranch(w, "app", branch, pin, "tests/stale_test.go")
	plan := filepath.Join(w.capsule, "artifacts", "integrate", "repair-plan.json")
	repairPlan(t, plan, map[string]any{"name": "app", "branch": branch, "base": pin, "head": fixHead,
		"units": []string{"TestStale"}, "items": []string{"items:p#1"}})
	out := filepath.Join(w.capsule, "artifacts", "integrate", "land.json")
	exit, res, d, errb := runLand(w, out, "--repair", plan)
	if exit != 0 || res.Verdict != VerdictPass || len(d.Fixes) != 1 {
		t.Fatalf("exit %d, %+v %+v\n%s", exit, res, d.Fixes, errb)
	}
	f := d.Fixes[0]
	if f.Name != "app" || f.Branch != branch || f.PR == "" || f.Merge == "" || strings.Join(f.Units, ",") != "TestStale" || f.Why != "" {
		t.Fatalf("the landed fix: %+v", f)
	}
	if f.Merge != w.originMain("app") || res.Heads["app"] != f.Merge || d.Heads["app"] != f.Merge || w.head("app") != f.Merge {
		t.Fatalf("the pin follows the fix's merge onto the branch: %+v %v", f, res.Heads)
	}
	if w.prCount("app") != 2 || w.prFile("app", 2, "state") != "MERGED" || w.prFile("app", 2, "head") != branch {
		t.Fatalf("one fix PR, merged: %d", w.prCount("app"))
	}
	// a crash between the merge and its record: the next run reads the
	// merged PR back and opens none
	raw, err := os.ReadFile(d.Plan)
	if err != nil {
		t.Fatal(err)
	}
	trimmed := strings.Replace(string(raw), f.Merge, "", 1)
	if trimmed == string(raw) {
		t.Fatalf("the plan record carries the fix's merge:\n%s", raw)
	}
	if err := os.WriteFile(d.Plan, []byte(trimmed), 0o644); err != nil {
		t.Fatal(err)
	}
	exit, res, d, errb = runLand(w, out, "--repair", plan)
	if exit != 0 || d.Fixes[0].Merge != f.Merge || w.prCount("app") != 2 || res.Heads["app"] != f.Merge {
		t.Fatalf("the re-run reads the merged PR back: exit %d, %+v\n%s", exit, d.Fixes, errb)
	}
	// a refused merge keeps the PR for the next run (exit 1, the why)
	w3 := newGitWorld(t, "app")
	batch3 := filepath.Join(w3.capsule, "artifacts", "integrate", "batch.json")
	pin3 := w3.originMain("app")
	w3.writeBatch(batch3, map[string]string{"app": pin3})
	fix3 := repairBranch(w3, "app", branch, pin3, "tests/stale_test.go")
	plan3 := filepath.Join(w3.capsule, "artifacts", "integrate", "repair-plan.json")
	repairPlan(t, plan3, map[string]any{"name": "app", "branch": branch, "base": pin3, "head": fix3, "units": []string{"TestStale"}, "items": []string{"items:p#1"}})
	out3 := filepath.Join(w3.capsule, "artifacts", "integrate", "land.json")
	if err := os.WriteFile(filepath.Join(w3.ghState, "fail-created-merge"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	exit, res, d, errb = runLand(w3, out3, "--repair", plan3)
	if exit != 1 || res.Verdict != VerdictFail || !strings.Contains(res.Summary, "repos/app") || d.Fixes[0].Why == "" || res.Heads["app"] != pin3 || w3.prFile("app", 1, "state") != "OPEN" {
		t.Fatalf("the refused merge: exit %d, %+v, %+v\n%s", exit, res, d.Fixes, errb)
	}
	exit, res, d, errb = runLand(w3, out3, "--repair", plan3)
	if exit != 0 || d.Fixes[0].Merge == "" || d.Fixes[0].Why != "" || w3.prCount("app") != 1 || res.Heads["app"] != w3.originMain("app") {
		t.Fatalf("the next run merges the same PR: exit %d, %+v\n%s", exit, d.Fixes, errb)
	}
}

// TestLandLandsEachRoundsRepair: the same repo's second repair round lands
// beside the first — its own PR, the pins following the second merge.
func TestLandLandsEachRoundsRepair(t *testing.T) {
	w := newGitWorld(t, "app")
	batch := filepath.Join(w.capsule, "artifacts", "integrate", "batch.json")
	pin := w.originMain("app")
	w.writeBatch(batch, map[string]string{"app": pin})
	branch := "integrate/repair-wi_batch"
	plan := filepath.Join(w.capsule, "artifacts", "integrate", "repair-plan.json")
	out := filepath.Join(w.capsule, "artifacts", "integrate", "land.json")
	fix1 := repairBranch(w, "app", branch, pin, "tests/first_test.go")
	repairPlan(t, plan, map[string]any{"name": "app", "branch": branch, "base": pin, "head": fix1, "units": []string{"TestFirst"}, "items": []string{"items:p#1"}})
	exit, _, d, errb := runLand(w, out, "--repair", plan)
	if exit != 0 || d.Fixes[0].Merge == "" {
		t.Fatalf("the first round lands: exit %d, %+v\n%s", exit, d.Fixes, errb)
	}
	merge1 := d.Fixes[0].Merge
	fix2 := repairBranch(w, "app", branch, merge1, "tests/second_test.go")
	repairPlan(t, plan, map[string]any{"name": "app", "branch": branch, "base": merge1, "head": fix2, "units": []string{"TestSecond"}, "items": []string{"items:p#1"}})
	exit, res, d, errb := runLand(w, out, "--repair", plan)
	merge2 := d.Fixes[0].Merge
	if exit != 0 || merge2 == "" || merge2 == merge1 || merge2 != w.originMain("app") || res.Heads["app"] != merge2 || w.prCount("app") != 2 {
		t.Fatalf("the second round's own PR merged: exit %d, %+v %v\n%s", exit, d.Fixes, res.Heads, errb)
	}
}
