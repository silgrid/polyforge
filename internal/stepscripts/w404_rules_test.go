package stepscripts

// w404_rules_test.go: the integration lane's command rules on the batch
// fixture (integrate_test.go): what the triage blames — a pre-existing
// red nothing, an added test broken by another landing that landing, a
// person's direct commit itself — a passed repo beside a red one, the
// green tag refused without every repo's tag, and the lane's own tagger.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ruleCheck is the fixture's gate (batchCheck) with TestNew in place of
// TestFlaky: TestNew runs only where its test file exists, and is red
// while the tree carries `breaks-new`.
const ruleCheck = `#!/bin/sh
unit=${1:-}
red=0
if [ -z "$unit" ] || [ "$unit" = TestBroken ]; then
  if [ -e broken ]; then
    echo "--- FAIL: TestBroken (0.00s)"; echo "    broken_test.go:3: the tree carries broken"; red=1
  else
    echo "--- PASS: TestBroken (0.00s)"
  fi
fi
if [ -e pkg/new_test.go ] && { [ -z "$unit" ] || [ "$unit" = TestNew ]; }; then
  if [ -e breaks-new ]; then
    echo "--- FAIL: TestNew (0.00s)"; echo "    new_test.go:3: the tree carries breaks-new"; red=1
  else
    echo "--- PASS: TestNew (0.00s)"
  fi
fi
if [ "$red" = 1 ]; then
  echo "FAIL"; echo "FAIL	example.invalid/demo/pkg	0.01s"; exit 1
fi
echo "PASS"; echo "ok  	example.invalid/demo/pkg	0.01s"
`

// reseed commits files onto origin's main as a new base and tags it green
// (green/20261101-2, newer than the fixture's): the baseline every triage
// then reads.
func (f *batchFixture) reseed(files map[string]string) string {
	t := f.t
	t.Helper()
	for rel, body := range files {
		writeFile(t, f.seed, rel, body)
	}
	c := commitAll(t, f.seed, "reseed")
	gitT(t, f.seed, "tag", "-a", "-m", "{}", "green/20261101-2")
	gitT(t, f.seed, "push", "-q", "origin", "main", "refs/tags/green/20261101-2")
	return c
}

// mainCommit is a commit pushed straight onto origin's main — no landed
// item's merge (a human's): it answers the commit.
func (f *batchFixture) mainCommit(msg string, files map[string]string) string {
	t := f.t
	t.Helper()
	for rel, body := range files {
		writeFile(t, f.seed, rel, body)
	}
	c := commitAll(t, f.seed, msg)
	gitT(t, f.seed, "push", "-q", "origin", "main")
	return c
}

// addRepo adds a second task repo to the batch capsule: its own origin
// whose base commit is tagged green, cloned into repos/<name>; it answers
// the clone that lands into that origin.
func (f *batchFixture) addRepo(name string) string {
	t := f.t
	t.Helper()
	root := filepath.Dir(f.dir)
	origin, seed := filepath.Join(root, name+".git"), filepath.Join(root, name+"-seed")
	gitT(t, root, "init", "-q", "--bare", "-b", "main", origin)
	gitT(t, root, "clone", "-q", origin, seed)
	gitT(t, seed, "checkout", "-q", "-B", "main")
	writeFile(t, seed, "README", name+"\n")
	commitAll(t, seed, "base")
	gitT(t, seed, "tag", "-a", "-m", "{}", "green/20261101-1")
	gitT(t, seed, "push", "-q", "origin", "main", "refs/tags/green/20261101-1")
	gitT(t, root, "clone", "-q", origin, filepath.Join(f.dir, "repos", name))
	return seed
}

// landIn lands an item into repo through its clone seed (addRepo).
func (f *batchFixture) landIn(seed, repo, id, slug string, files map[string]string) string {
	t := f.t
	t.Helper()
	gitT(t, seed, "checkout", "-q", "-b", "feat-"+id)
	for rel, body := range files {
		writeFile(t, seed, rel, body)
	}
	commitAll(t, seed, id)
	gitT(t, seed, "checkout", "-q", "main")
	gitT(t, seed, "merge", "-q", "--no-ff", "-m", "Merge "+id, "feat-"+id)
	merge := gitT(t, seed, "rev-parse", "HEAD")
	gitT(t, seed, "push", "-q", "origin", "main")
	f.items = append(f.items, map[string]any{"id": id, "slug": slug, "status": "wrapped", "reporter": "usr_" + id,
		"attrs": map[string]any{"integration": map[string]any{"state": "landed", "merge_commits": map[string]any{repo: []any{map[string]any{"sha": merge, "merge": true}}}}}})
	return merge
}

// redTriage collects, runs the gate (red) and the triage, and answers the
// triage's one unit.
func (f *batchFixture) redTriage() triageUnitDetail {
	t := f.t
	t.Helper()
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	if exit, res, errb := f.gate(); exit != 1 || res == nil {
		t.Fatalf("the gate is red: exit %d\n%s", exit, errb)
	}
	exit, res, errb := f.triage()
	if exit != 1 || res == nil {
		t.Fatalf("the triage: exit %d\n%s", exit, errb)
	}
	var td triageDetails
	detailsOf(t, res, &td)
	if len(td.Units) != 1 {
		t.Fatalf("one failing unit: %+v", td.Units)
	}
	return td.Units[0]
}

// TestW404PreExistingRedBlamesNoItem: a unit red at the batch's start too,
// with the same signature, is pre-existing — it blames no landing.
func TestW404PreExistingRedBlamesNoItem(t *testing.T) {
	f := newBatchFixture(t)
	f.reseed(map[string]string{"broken": "x\n"})
	f.land("wi_a", "p#2", map[string]string{"pkg/a.go": "package pkg\n"})
	u := f.redTriage()
	if u.Unit != "TestBroken" || u.Class != "pre_existing" || u.Item != "" || !strings.Contains(u.Why, "the batch's start") {
		t.Fatalf("pre-existing at the start, no landing blamed: %+v", u)
	}
}

// TestW404AnAddedTestBrokenByAnotherItemIsBlamed: a unit the baseline does
// not have is the batch's, never pre-existing, and the bisection takes
// "absent" as "not failing": the landing that broke it is blamed, not the
// one that added it.
func TestW404AnAddedTestBrokenByAnotherItemIsBlamed(t *testing.T) {
	f := newBatchFixture(t)
	f.reseed(map[string]string{"tests/check.sh": ruleCheck})
	f.land("wi_t", "p#1", map[string]string{"pkg/new_test.go": "package pkg\n\nfunc TestNew(t *testing.T) {}\n"})
	mX := f.land("wi_x", "p#2", map[string]string{"breaks-new": "x\n", "pkg/x.go": "package pkg\n"})
	u := f.redTriage()
	if u.Unit != "TestNew" || u.Class != "attributed" || u.Item != "items:p#2" || u.Commit != mX || !strings.Contains(u.Why, "bisection: first red at the merge "+mX[:12]) {
		t.Fatalf("TestNew is the batch's, bisected to p#2: %+v", u)
	}
	if !strings.Contains(u.Base, "does not exist") {
		t.Fatalf("the baseline's verdict names the absent test: %q", u.Base)
	}
}

// TestW404ADirectCommitIsALandingAndBlamed: a commit pushed straight to
// main between two lane merges breaks the gate. It is a landing like any
// other (a person's, no work item): the bisection blames it.
func TestW404ADirectCommitIsALandingAndBlamed(t *testing.T) {
	f := newBatchFixture(t)
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	human := f.mainCommit("a human commit breaking pkg", map[string]string{"broken": "x\n"})
	f.land("wi_b", "p#2", map[string]string{"pkg/b.go": "package pkg\n"})
	u := f.redTriage()
	if u.Class != "attributed" || u.Item != "commit:app:"+human || u.Commit != human || u.Outside != "" {
		t.Fatalf("the direct commit is blamed: %+v (human %s)", u, human)
	}
}

// TestW404ASingleCandidateIsCheckedAgainstHistory: a landing is not blamed
// on its area alone. A direct commit broke the test before the lane's
// merge; the unit is red at that merge and at its first parent too, so the
// bisection runs and blames the direct commit.
func TestW404ASingleCandidateIsCheckedAgainstHistory(t *testing.T) {
	f := newBatchFixture(t)
	human := f.mainCommit("a human commit breaking pkg", map[string]string{"broken": "x\n"})
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	u := f.redTriage()
	if u.Item != "commit:app:"+human || u.Commit != human {
		t.Fatalf("bisected to the direct commit: %+v (human %s)", u, human)
	}
}

// writeGateRepos writes a gate.py result by hand: each repo judged at its
// head, passed or not, tagged or not.
func (f *batchFixture) writeGateRepos(repos map[string]struct {
	head, tag string
	passed    bool
}) {
	rs := map[string]any{}
	for name, r := range repos {
		rs[name] = map[string]any{"head": r.head, "tag": r.tag, "result": map[string]any{"commit": r.head, "passed": r.passed, "runner": "gate.py", "runner_version": "2"}}
	}
	res := &Result{Schema: Schema, Command: NameGate, Details: map[string]any{"mode": "capsule", "gated": sortedStrings(repos), "repos": rs}}
	if err := WriteResult(f.art("gate.json"), res); err != nil {
		f.t.Fatal(err)
	}
}

// writeDecision writes the full-gate's decision file.
func (f *batchFixture) writeDecision(result string) {
	writeFile(f.t, f.dir, "artifacts/integrate/gate-decision.json", `{"round": 1, "result": "`+result+`"}`)
}

// TestW404APassedRepoOfARedBatch: a batch gates two repos; app fails, lib
// passes, and the gate tags nothing (it tags only when every gated repo
// passed). The batch closes red with no tag; its end is both repos' pins —
// the next batch starts there, lib's unmoved head included.
func TestW404APassedRepoOfARedBatch(t *testing.T) {
	f := newBatchFixture(t)
	lib := f.addRepo("lib")
	f.land("wi_r", "p#1", map[string]string{"broken": "x\n"})
	f.landIn(lib, "lib", "wi_y", "p#2", map[string]string{"y.txt": "y\n"})
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	var d collectDetails
	detailsOf(t, readResult(t, f.art("batch.json")), &d)
	if strings.Join(d.Gated, ",") != "app,lib" {
		t.Fatalf("both repos gated: %v", d.Gated)
	}
	app, libHead := d.Heads["app"], d.Heads["lib"]
	f.writeGateRepos(map[string]struct {
		head, tag string
		passed    bool
	}{"app": {head: app}, "lib": {head: libHead, passed: true}})
	f.writeDecision("red")
	_ = os.Remove(f.art("land.json"))
	exit, res, errb := f.close()
	if exit != 0 || res == nil {
		t.Fatalf("a red batch with a passed repo closes red: exit %d %+v\n%s", exit, res, errb)
	}
	var cd closeDetails
	detailsOf(t, res, &cd)
	ib := cd.IntegrationBatch
	if ib["result"] != "red" || ib["tags"] != nil {
		t.Fatalf("red, nothing tagged: %v", ib)
	}
	if main, _ := ib["main"].(map[string]any); len(main) != 2 || main["app"] != app || main["lib"] != libHead {
		t.Fatalf("the batch's end is both repos' pins: %v", ib["main"])
	}
}

// TestW404AnAllPassBatchMissingATagIsRefused: a batch whose every judged
// repo passed closes green only on every repo's green tag — two repos, one
// tagged or none, is refused (exit 2: the gate's --mark-green did not
// land), never closed green.
func TestW404AnAllPassBatchMissingATagIsRefused(t *testing.T) {
	f := newBatchFixture(t)
	lib := f.addRepo("lib")
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	f.landIn(lib, "lib", "wi_y", "p#2", map[string]string{"y.txt": "y\n"})
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	var d collectDetails
	detailsOf(t, readResult(t, f.art("batch.json")), &d)
	app, libHead := d.Heads["app"], d.Heads["lib"]
	f.writeDecision("green")
	for name, tags := range map[string][2]string{
		"one tag":  {"green/20261111-1", ""},
		"no tags":  {"", ""},
		"lib only": {"", "green/20261111-1"},
	} {
		f.writeGateRepos(map[string]struct {
			head, tag string
			passed    bool
		}{"app": {head: app, tag: tags[0], passed: true}, "lib": {head: libHead, tag: tags[1], passed: true}})
		exit, res, errb := f.close()
		if exit != 2 || res == nil || res.Verdict != VerdictError || !strings.Contains(res.Summary, "carries no green tag") {
			t.Fatalf("%s: an all-pass batch missing a tag: exit %d %+v\n%s", name, exit, res, errb)
		}
	}
}

// TestW404TheGreenTagIsTheLanesOwn (v1 TestW404LandedBatchGoesGreen): the
// green tag gate.py writes on the pinned head carries the lane's own
// identity as its tagger, never the host's.
func TestW404TheGreenTagIsTheLanesOwn(t *testing.T) {
	f := newBatchFixture(t)
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	exit, res, errb := f.gate("--mark-green", "--summary", "batch wi_batch")
	if exit != 0 || res == nil {
		t.Fatalf("gate.py: exit %d\n%s", exit, errb)
	}
	var gd gateDetails
	detailsOf(t, res, &gd)
	tag := gd.Tags["app"]
	if tag == "" {
		t.Fatalf("no green tag: %+v", gd)
	}
	gitT(t, f.seed, "fetch", "-q", "origin", "refs/tags/"+tag+":refs/tags/"+tag)
	if tagger := gitT(t, f.seed, "for-each-ref", "--format=%(taggername) %(taggeremail)", "refs/tags/"+tag); tagger != laneIdentity {
		t.Fatalf("the green tag's tagger is the lane: %q, want %q", tagger, laneIdentity)
	}
}
