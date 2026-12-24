package test

// butler_closed_loop_test.go: the deterministic butler closed loop
// — the e2e suite that replaced the real-model scenario replay in the
// release gate. No model anywhere: the butler is a script that follows the
// plan and calls the REAL `pf run …` verbs against a REAL station (the dev
// entry) and a REAL aihub, so every dispatch and decision is observable as
// artifacts, and each scenario judges those artifacts only: the guard
// ledger (ledger.jsonl), run.json, hand-offs.jsonl, evidence.jsonl, the
// work item's status and comment thread, and the git state of the landing
// chain.
//
// The scenarios, one top-level test each (e2e-parallel.sh runs one process
// per test, so the suite's wall is the slowest scenario):
//
//	TestButlerClosedLoopRunsStepsToLanding the whole chain: start → step →
//	                             hand-off (done and fail→rework) → wake →
//	                             run check against the step's owes → the
//	                             sync/publish/merge tools → decide --done →
//	                             wrap-up
//	TestButlerClosedLoopRunsTwoTicketsConcurrently two tickets driven at
//	                             once, two runs that never touch each other
//	TestButlerClosedLoopRecoversAfterKill the station SIGKILLed mid-step and
//	                             restarted on the same state: the orphan
//	                             session ends, the recovery report lands in
//	                             the ledger, the script goes on
//	TestButlerClosedLoopParksAtReworkLimit review fails back to fix past the
//	                             lane's rework budget: the run parks in
//	                             needs_owner and stops advancing
//	TestButlerClosedLoopAsksAndAutoCites the PASK shape: an ask hand-off
//	                             parks with --question (one owner message in
//	                             the same operation, the step's latest
//	                             evidence auto-cited), the owner's ack
//	                             resumes the run, the reply is written back
//	                             to the ticket's 已定 and rides the next
//	                             dispatch
//	TestButlerClosedLoopRefusedDoneRunsTheOwingStepAgain a --done the
//	                             completion check refuses, made good
//	TestButlerClosedLoopReworkLimitOwnerAnswerAndRestart the owner's answer
//	                             resumes a run parked at its rework limit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// ---------------------------------------------------------------------------
// Scripted plans: the butler persona reads project_steps (a `:tool` suffix
// names a tool step: `pf run <name>` instead of `pf agent start --role step`), the step
// persona reads by_step (one action per dispatch of the step).

// butlerLoopPlan writes the closed-loop plan: session steps scripted by_step,
// the butler's step list given verbatim.
func butlerLoopPlan(t *testing.T, inst *v1Install, wi string, byStep map[string][]map[string]any, projectSteps ...string) {
	t.Helper()
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"by_step":       byStep,
		"project_steps": projectSteps,
		"session_turn":  true,
	})
}

// butlerLoopDone is one completed session-step dispatch.
func butlerLoopDone(step string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "completed"}
}

// butlerLoopLane edits the vehicle lane's header for one scenario: old, new pairs.
func butlerLoopLane(t *testing.T, inst *v1Install, edits ...string) {
	t.Helper()
	dir := copyWorkflowsTrees(t, nil, filepath.Join(inst.root, "workflows"))
	writeVehicle(t, dir, 2, false, false)
	path := filepath.Join(dir, vehicleLane, "LANE.md")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.NewReplacer(edits...).Replace(string(raw))), 0o644); err != nil {
		t.Fatal(err)
	}
	inst.strippedWF = dir
}

// butlerLoopFail is one failed review: its hand-off carries the back header the
// butler's rework decision reads.
func butlerLoopFail(step, reason string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "fail",
		"output": map[string]any{"back": "fix", "fail_reason": reason}}
}

// ---------------------------------------------------------------------------
// Artifacts: the guard ledger, the run, the handoffs, the evidence.

type butlerLoopChange struct {
	Kind, Action, Step, Session, Cause, Why, Target, Tool string
	Evidence                                              []string
	Result                                                struct{ Status string }
}

type butlerLoopEntry struct {
	Seq    int
	Change butlerLoopChange
}

func butlerLoopLedger(t *testing.T, dir string) []butlerLoopEntry {
	t.Helper()
	return committedRows[butlerLoopEntry](t, filepath.Join(dir, "ledger.jsonl"))
}

// butlerLoopMoves renders the ledger as one compact move per line: the step
// starts, the handoffs (the ledger's hand-off entries carry no step — the
// run's current step is carried along), the decisions (with their
// targets) and the tool rounds — the scenario scripts compare against
// this sequence.
func butlerLoopMoves(ledger []butlerLoopEntry) []string {
	var out []string
	step := ""
	for _, e := range ledger {
		c := e.Change
		switch c.Kind {
		case "run.opened":
			out = append(out, "opened")
		case "run.resumed":
			out = append(out, "resumed")
		case "step.started":
			step = c.Step
			out = append(out, "start:"+c.Step)
		case "step.handed_off":
			out = append(out, "hand:"+step)
		case "step.ended":
			out = append(out, "ended:"+c.Cause)
		case "decision":
			if c.Action == "next" || c.Action == "rework" {
				step = c.Target
			}
			out = append(out, c.Action+":"+c.Target)
		case "tool.started":
			step = c.Step
			out = append(out, "toolstart:"+c.Step)
		case "tool.done":
			out = append(out, "tooldone:"+c.Tool+"="+c.Result.Status)
		}
	}
	return out
}

func butlerLoopWantMoves(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("ledger moves:\n got  %v\n want %v", got, want)
	}
}

type butlerLoopHandoff struct {
	Step, Status string
	Round        int
}

func butlerLoopHandoffs(t *testing.T, dir string) []butlerLoopHandoff {
	t.Helper()
	return committedRows[butlerLoopHandoff](t, filepath.Join(dir, "handoffs.jsonl"))
}

type butlerLoopEvidence struct {
	ID, Label, Step string
	Exit            int
	Heads           map[string]struct{ Head string }
}

func butlerLoopEvidenceRows(t *testing.T, dir string) []butlerLoopEvidence {
	t.Helper()
	return committedRows[butlerLoopEvidence](t, filepath.Join(dir, "evidence.jsonl"))
}

type butlerLoopRun struct {
	Status, Awaiting, Step string
	Round, Rework          int
}

func butlerLoopRunState(t *testing.T, dir string) butlerLoopRun {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		t.Fatal(err)
	}
	var run butlerLoopRun
	if err := json.Unmarshal(raw, &run); err != nil {
		t.Fatal(err)
	}
	return run
}

// butlerLoopComments answers the work item's comment thread — where the guard's
// decision ledger is published ([ledgerSeq=N] step@round → action lines,
// the cited evidence on the 证据 line).
func butlerLoopComments(t *testing.T, inst *v1Install, wi string) []string {
	t.Helper()
	raw, err := inst.client.GetWorkItemRaw(wi)
	if err != nil {
		t.Fatalf("get work item %s: %v", wi, err)
	}
	var item struct {
		Comments []struct{ Body string } `json:"comments"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("work item %s undecodable: %v (%s)", wi, err, raw)
	}
	var out []string
	for _, c := range item.Comments {
		out = append(out, c.Body)
	}
	return out
}

// butlerLoopOwnerBox reads the owner's mailbox through the CLI (msg inbox).
func butlerLoopOwnerBox(t *testing.T, d *v1Daemon) []map[string]any {
	t.Helper()
	code, out, errText := pfAs(t, d, "--json", "msg", "inbox", "--project", v1Project)
	if code != 0 {
		t.Fatalf("msg inbox: %d %s %s", code, out, errText)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatalf("msg inbox undecodable: %v (%s)", err, out)
	}
	return rows
}

// ---------------------------------------------------------------------------
// The landing lane (the main chain): the vehicle lane with the landing
// steps — fix → review (back fix) → sync → evidence (owes the
// loop-labeled evidence) → publish → merge.

func butlerLoopLandingLane(t *testing.T, inst *v1Install) {
	t.Helper()
	dir := copyWorkflowsTrees(t, nil, filepath.Join(inst.root, "workflows"))
	steps := filepath.Join(dir, vehicleLane, "steps")
	if err := os.MkdirAll(steps, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"fix.md", "review.md", "evidence.md"} {
		if err := os.WriteFile(filepath.Join(steps, name), []byte("Complete "+name+" and hand off.\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	body := `---
format: 1
lane: ` + vehicleLane + `
summary: The butler-loop landing vehicle.
max_rework: 2
steps:
  - id: fix
    run: session
    brief: steps/fix.md
  - id: review
    run: session
    brief: steps/review.md
    back: [fix]
  - id: sync
    run: tool:sync
  - id: evidence
    run: session
    brief: steps/evidence.md
    owes: [{evidence: loop}]
  - id: publish
    run: tool:publish
  - id: merge
    run: tool:merge
---
Run in order. Return to fix on review failure.
`
	if err := os.WriteFile(filepath.Join(dir, vehicleLane, "LANE.md"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	inst.strippedWF = dir
}

// butlerLoopFakeGH is the stand-in for GitHub's PR API in the run tools' forge
// dialect (packages/execution/src/tools/forge.ts): `pr list` answers the
// one PR of the branch as the --json object the forge parses, `pr create`
// files it, `pr merge --merge --match-head-commit` performs a real --no-ff
// merge on the origin (a local bare repo) and records the merge commit.
const butlerLoopFakeGH = `#!/bin/sh
echo "gh $*" >> "$FAKE_GH_STATE/calls.log"
origin=$(git remote get-url origin 2>/dev/null) || { echo "fake gh: not in a repo with an origin" >&2; exit 2; }
S="$FAKE_GH_STATE/$(basename "$origin" .git)"; mkdir -p "$S/prs"
# The target branch asks for no checks (gh api --paginate --slurp: one page, no rules).
case "$1 $4" in "api "*/rules/branches/*) echo '[[]]'; exit 0 ;; esac
[ "$1" = pr ] || { echo "fake gh: unsupported: $*" >&2; exit 2; }
sub=$2; shift 2
head=""; base=main; state=all; match=""; method=""; target=""
while [ $# -gt 0 ]; do
  case "$1" in
    --head) head=$2; shift 2 ;;
    --base) base=$2; shift 2 ;;
    --state) state=$2; shift 2 ;;
    --limit|--title|--body) shift 2 ;;
    --match-head-commit) match=$2; shift 2 ;;
    --merge|--squash|--rebase) method=$1; shift ;;
    -*) shift ;;
    *) target=$1; shift ;;
  esac
done
find_pr() {
  for d in "$S"/prs/*; do
    [ -d "$d" ] && [ "$(cat "$d/head")" = "$head" ] || continue
    PR=$d; return 0
  done
  return 1
}
emit() {
  mc=null; [ -s "$1/merge" ] && mc="{\"oid\":\"$(cat "$1/merge")\"}"
  printf '[{"number":%s,"url":"%s","state":"%s","headRefOid":"%s","mergeCommit":%s}]\n' \
    "$(basename "$1")" "$(cat "$1/url")" "$(cat "$1/state")" "$(cat "$1/oid")" "$mc"
}
case "$sub" in
  list)
    if find_pr; then
      st=$(cat "$PR/state")
      case "$state" in
        open) [ "$st" = OPEN ] || { echo "[]"; exit 0; } ;;
        merged) [ "$st" = MERGED ] || { echo "[]"; exit 0; } ;;
      esac
      emit "$PR"
    else
      echo "[]"
    fi ;;
  create)
    for d in "$S"/prs/*; do
      if [ -d "$d" ] && [ "$(cat "$d/head")" = "$head" ] && [ "$(cat "$d/state")" = OPEN ]; then
        echo "a pull request for branch \"$head\" already exists" >&2; exit 1
      fi
    done
    n=$(( $(ls "$S/prs" | wc -l) + 1 )); d="$S/prs/$n"; mkdir -p "$d"
    oid=$(git ls-remote "$origin" "refs/heads/$head" | cut -f1)
    [ -n "$oid" ] || { echo "fake gh: branch $head is not on the origin" >&2; exit 1; }
    echo "$head" > "$d/head"; echo "$oid" > "$d/oid"; echo "$base" > "$d/base"; echo OPEN > "$d/state"
    echo "https://github.com/fake/$(basename "$S")/pull/$n" > "$d/url"; cat "$d/url" ;;
  merge)
    d="$S/prs/$target"
    [ "$method" = --merge ] || { echo "fake gh: refusing merge method '$method'" >&2; exit 1; }
    [ "$(cat "$d/state")" = OPEN ] || { echo "fake gh: PR not open" >&2; exit 1; }
    if [ -n "$match" ] && [ "$(git ls-remote "$origin" "refs/heads/$(cat "$d/head")" | cut -f1)" != "$match" ]; then
      echo "fake gh: the PR's head is not $match" >&2; exit 1
    fi
    w=$(mktemp -d); trap 'rm -rf "$w"' EXIT
    git clone -q "$origin" "$w/c" || exit 1
    ( cd "$w/c" && git checkout -q "$(cat "$d/base")" &&
      git merge -q --no-ff -m "Merge pull request #${target} from $(cat "$d/head")" "origin/$(cat "$d/head")" &&
      git push -q origin "HEAD:refs/heads/$(cat "$d/base")" ) || exit 1
    git --git-dir "$w/c/.git" rev-parse HEAD > "$d/merge"
    echo MERGED > "$d/state" ;;
esac
`

// butlerLoopForge is one scenario's fake GitHub: a bin dir with the fake gh
// first on the station's PATH, its state dir, and the task repo's bare
// origin (main seeded with a baseline).
type butlerLoopForge struct {
	bin, state, bare string
}

func butlerLoopNewForge(t *testing.T, repo string) *butlerLoopForge {
	t.Helper()
	root := shortTmp(t, "pf572forge")
	t.Cleanup(func() { os.RemoveAll(root) })
	f := &butlerLoopForge{bin: filepath.Join(root, "bin"), state: filepath.Join(root, "gh"), bare: filepath.Join(root, repo+".git")}
	for _, d := range []string{f.bin, f.state} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(f.bin, "gh"), []byte(butlerLoopFakeGH), 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, "", "init", "-q", "--bare", "-b", "main", f.bare)
	seed := filepath.Join(root, "seed-"+repo)
	gitRun(t, "", "clone", "-q", f.bare, seed)
	if err := os.WriteFile(filepath.Join(seed, "README"), []byte(repo+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, seed, "add", "-A")
	gitRun(t, seed, "commit", "-q", "-m", "baseline")
	gitRun(t, seed, "push", "-q", "origin", "HEAD:refs/heads/main")
	return f
}

// daemonEnv puts the fake gh first on the station's PATH (the forge's `gh`
// calls resolve there) with its state beside it.
func (f *butlerLoopForge) daemonEnv() daemonOpt {
	sep := string(os.PathListSeparator)
	return optEnv("PATH="+f.bin+sep+os.Getenv("PATH"), "FAKE_GH_STATE="+f.state)
}

// butlerLoopGit runs git against the bare origin (outside any worktree).
func (f *butlerLoopForge) git(t *testing.T, args ...string) string {
	t.Helper()
	return gitRun(t, f.bare, args...)
}

// ---------------------------------------------------------------------------
// Scenario 1: the main chain.

func TestButlerClosedLoopRunsStepsToLanding(t *testing.T) {
	forge := butlerLoopNewForge(t, "demo-src")
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forge.bare}})
	butlerLoopLandingLane(t, inst)
	commit := func(n string) string {
		return "cd repos/demo-src && echo 'loop work " + n + "' >> work.txt && git add -A && " +
			"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'fix work " + n + "'"
	}
	wi := inst.newWI(t, "pf572: the butler drives a ticket to a landed close", nil, nil)
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix":      {{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{commit("one")}}, {"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{commit("two")}}},
		"review":   {butlerLoopFail("review", "the review found the first red"), butlerLoopDone("review")},
		"evidence": {{"do": "envelope", "id": "evidence", "outcome": "completed", "run": []string{"pf step run --label loop -- git -C repos/demo-src rev-parse HEAD"}}},
	}, "fix", "review", "sync:tool", "evidence", "publish:tool", "merge:tool")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi, forge.daemonEnv())

	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	onlyTicketButlers(t, d, wi)

	// The ledger tells the whole chain: one charged rework, then the walk
	// through sync and evidence into publish and merge, then done.
	ledger := butlerLoopLedger(t, dir)
	butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
		"opened",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "next:sync",
		"toolstart:sync", "tooldone:sync=ff", "next:evidence",
		"start:evidence", "hand:evidence", "next:publish",
		"toolstart:publish", "tooldone:publish=published", "next:merge",
		"toolstart:merge", "tooldone:merge=merged",
		"done:",
	})
	if run := butlerLoopRunState(t, dir); run.Status != "done" || run.Rework != 1 || run.Step != "merge" {
		t.Fatalf("final run: %+v", run)
	}
	// The handoffs carry the three shapes the chain saw: done, fail (with
	// the back header the rework read) and done again.
	for i, want := range []butlerLoopHandoff{
		{"fix", "done", 1}, {"review", "fail", 3}, {"fix", "done", 5}, {"review", "done", 7}, {"evidence", "done", 11},
	} {
		got := butlerLoopHandoffs(t, dir)
		if i >= len(got) || got[i] != want {
			t.Fatalf("handoff %d: %+v, want %+v (all: %+v)", i, got[min(i, len(got)-1)], want, got)
		}
	}
	// The evidence the lane's check reads: one loop-labeled row, exit 0,
	// taken at the head the merge then landed.
	rows := butlerLoopEvidenceRows(t, dir)
	if len(rows) != 1 || rows[0].Label != "loop" || rows[0].Step != "evidence" || rows[0].Exit != 0 {
		t.Fatalf("evidence rows: %+v", rows)
	}
	// The butler checked the owes itself (its journal), and the public
	// check agrees: the evidence is fresh at the current heads.
	butler := butlerJournal(t, d)
	checked := false
	for _, row := range butler {
		if row["type"] == "check" && row["step"] == "evidence" {
			checked = true
		}
	}
	if !checked {
		t.Fatalf("the butler never checked the evidence step's owes (journal: %+v)", butler)
	}
	code, out, errText := pfAs(t, d, "--json", "run", "check", wi, "evidence")
	var owes []struct{ Owe, Status string }
	if code != 0 || json.Unmarshal([]byte(out), &owes) != nil || len(owes) != 1 || owes[0].Owe != "evidence:loop" || owes[0].Status != "ok" {
		t.Fatalf("run check: %d %s %s → %+v", code, out, errText, owes)
	}
	// The landing: origin/main carries the merge commit with the verified
	// head as its second parent, and the ticket's branch is gone.
	parents := strings.Fields(forge.git(t, "log", "--format=%P", "-1", "main"))
	second := strings.TrimSpace(forge.git(t, "rev-parse", "main^2"))
	verified := rows[0].Heads["demo-src"].Head
	if len(parents) != 2 || second != verified || second == parents[0] {
		t.Fatalf("the merge commit's parents %v (verified head %s)", parents, verified)
	}
	if out := forge.git(t, "branch", "--list", "pf/"+wi); strings.TrimSpace(out) != "" {
		t.Fatalf("the landed branch survived on origin: %q", out)
	}
	// The decision ledger is published as the ticket's comment thread, the
	// evidence-citing decisions carrying their citations.
	comments := butlerLoopComments(t, inst, wi)
	var cited int
	for _, body := range comments {
		if strings.Contains(body, "next publish") && strings.Contains(body, "证据：1") {
			cited++
		}
	}
	if cited != 1 || len(comments) < 8 {
		t.Fatalf("decision comments: %d cited, %d total (%v)", cited, len(comments), comments)
	}
	// The wrap-up: one run summary for the lane, its outcome done.
	var summaries struct {
		Items []struct {
			WorkItemID string          `json:"work_item_id"`
			Summary    json.RawMessage `json:"summary"`
		} `json:"items"`
	}
	if err := inst.client.Do("GET", "/api/v1/run-summaries?lane="+vehicleLane+"&project="+v1Project, nil, &summaries); err != nil {
		t.Fatalf("run summaries: %v", err)
	}
	found := false
	for _, row := range summaries.Items {
		if row.WorkItemID != wi {
			continue
		}
		found = true
		var summary struct {
			Outcome struct{ Status, Reason string }
			Steps   []struct{ Step, Status string }
		}
		if err := json.Unmarshal(row.Summary, &summary); err != nil {
			t.Fatalf("the run summary of %s undecodable: %v (%s)", wi, err, row.Summary)
		}
		if summary.Outcome.Status != "done" || len(summary.Steps) != 5 {
			t.Fatalf("the run summary of %s: outcome %+v, %d steps (%s)", wi, summary.Outcome, len(summary.Steps), row.Summary)
		}
	}
	if !found {
		t.Fatalf("no run summary for %s: %+v", wi, summaries.Items)
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("the wrapped ticket still names a session: %+v", sess)
	}
}

// ---------------------------------------------------------------------------
// Scenario 2: two tickets at once.

func TestButlerClosedLoopRunsTwoTicketsConcurrently(t *testing.T) {
	inst := newV1Install(t)
	first := inst.newWI(t, "pf572: the first concurrent ticket", nil, nil)
	second := inst.newWI(t, "pf572: the second concurrent ticket", nil, nil)
	for _, wi := range []string{first, second} {
		butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
			"fix":    {butlerLoopDone("fix")},
			"review": {butlerLoopDone("review")},
		}, "fix", "review")
	}
	t.Cleanup(func() { killOrphans(first); killOrphans(second) })
	d := newSessionDaemon(t, inst, optHostConfig(map[string]any{"max_jobs": 2}))
	d.start()
	caps := map[string]string{}
	for _, wi := range []string{first, second} {
		caps[wi] = butlerLoopSubmit(t, d, wi)
	}
	for _, wi := range []string{first, second} {
		inst.waitWIStatus(t, wi, "done", 180*time.Second)
	}
	// Each run walked its own chain: its own opening, its own two sessions,
	// and nothing of the other ticket's in either ledger.
	var sessions [2]map[string]bool
	for i, wi := range []string{first, second} {
		ledger := butlerLoopLedger(t, caps[wi])
		butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
			"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "done:",
		})
		sessions[i] = map[string]bool{}
		for _, e := range ledger {
			if e.Change.Session != "" {
				sessions[i][e.Change.Session] = true
			}
		}
	}
	for s := range sessions[0] {
		if sessions[1][s] {
			t.Fatalf("the runs share session %s", s)
		}
	}
	for _, wi := range []string{first, second} {
		for _, row := range butlerLoopHandoffs(t, caps[wi]) {
			if row.Round > 3 || (row.Step != "fix" && row.Step != "review") || row.Status != "done" {
				t.Fatalf("%s: foreign handoff %+v", wi, row)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Scenario 3: kill -9 the station mid-step, restart on the same state.

func TestButlerClosedLoopRecoversAfterKill(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "pf572: the station dies mid-step", nil, nil)
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix":    {holdAction("fix", hold), butlerLoopDone("fix")},
		"review": {butlerLoopDone("review")},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi)

	// The first dispatch holds its tool call open: the run is mid-step.
	waitHeld(t, hold, 60*time.Second)
	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("the running ticket carries no session")
	}
	interrupted := butlerLoopLedger(t, dir)
	started := interrupted[len(interrupted)-1]
	if started.Change.Kind != "step.started" || started.Change.Step != "fix" {
		t.Fatalf("the run is not mid-fix: %+v", butlerLoopMoves(interrupted))
	}

	// kill -9: the held step process survives its station.
	d.crash()
	if len(orphanPIDs(wi)) == 0 {
		t.Fatal("the step process did not survive the station's kill")
	}

	// The same state again: the orphan session ends, the recovery report
	// enters the ledger, and the script resumes the interrupted step.
	d = restartSameDaemon(t, d, "pf572-restart.log")
	waitUntil(t, 15*time.Second, "the orphan step process outlived the restart", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
	waitDeadline(t, 30*time.Second, func() string {
		return fmt.Sprintf("no recovery report in the ledger (moves: %v)", butlerLoopMoves(butlerLoopLedger(t, dir)))
	}, func() bool {
		for _, e := range butlerLoopLedger(t, dir) {
			if e.Change.Kind == "step.ended" && e.Change.Cause == "station_restart" && e.Change.Session == started.Change.Session {
				return true
			}
		}
		return false
	})

	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	ledger := butlerLoopLedger(t, dir)
	butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
		"opened",
		"start:fix", "ended:station_restart", "start:fix", "hand:fix",
		"next:review", "start:review", "hand:review", "done:",
	})
	// The resume kept the interrupted step's session: the run recovered, not
	// restarted from scratch.
	resumed := false
	for _, e := range ledger {
		if e.Change.Kind == "step.started" && e.Change.Step == "fix" && e.Change.Session == started.Change.Session && e.Seq > started.Seq {
			resumed = true
		}
	}
	if !resumed {
		t.Fatalf("the interrupted fix was not resumed with session %s: %+v", started.Change.Session, ledger)
	}
	if run := butlerLoopRunState(t, dir); run.Status != "done" {
		t.Fatalf("final run: %+v", run)
	}
}

// ---------------------------------------------------------------------------
// Scenario 4: rework to the limit parks the run.

func TestButlerClosedLoopParksAtReworkLimit(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "pf572: review keeps failing back to fix", nil, nil)
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix":    {butlerLoopDone("fix"), butlerLoopDone("fix"), butlerLoopDone("fix")},
		"review": {butlerLoopFail("review", "red one"), butlerLoopFail("review", "red two"), butlerLoopFail("review", "red three")},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	_, dir := butlerLoopStart(t, inst, wi)

	// The lane's budget is two reworks; the third rework decision parks the
	// run in needs_owner awaiting the owner.
	inst.waitWIStatus(t, wi, "paused", 240*time.Second)
	if run := butlerLoopRunState(t, dir); run.Status != "needs_owner" || run.Awaiting != "owner" || run.Rework != 2 || run.Step != "review" {
		t.Fatalf("the parked run: %+v", run)
	}
	ledger := butlerLoopLedger(t, dir)
	butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
		"opened",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
	})
	if got := len(butlerLoopHandoffs(t, dir)); got != 6 {
		t.Fatalf("handoffs: %d, want the six scripted rounds", got)
	}
	// The three rework decisions are on the ticket's comment thread.
	var reworks int
	for _, body := range butlerLoopComments(t, inst, wi) {
		if strings.Contains(body, "→ rework fix") {
			reworks++
		}
	}
	if reworks != 3 {
		t.Fatalf("rework comments: %d, want 3 (%v)", reworks, butlerLoopComments(t, inst, wi))
	}
	// Past the wake window nothing advances: no new dispatch, no new
	// ledger entry — the parked run stays parked.
	parked := len(ledger)
	dispatches := len(w159Spawns(t, dir, "fakepi.jsonl"))
	time.Sleep(25 * time.Second)
	if again := butlerLoopLedger(t, dir); len(again) != parked {
		t.Fatalf("the parked run advanced: %v", butlerLoopMoves(again))
	} else if run := butlerLoopRunState(t, dir); run.Status != "needs_owner" || run.Awaiting != "owner" {
		t.Fatalf("the parked run changed: %+v", run)
	} else if got := len(w159Spawns(t, dir, "fakepi.jsonl")); got != dispatches {
		t.Fatalf("the parked run dispatched again: %d → %d", dispatches, got)
	}
}

// ---------------------------------------------------------------------------
// Scenario 5: park with a question (PASK), answer, resume.

func TestButlerClosedLoopAsksAndAutoCites(t *testing.T) {
	inst := newV1Install(t)
	question := "which wording should the final line take?"
	answer := "照复核建议的措辞收尾"
	content := "## 已定\n\n- 正文用中文\n\n" + v1AcceptanceContent
	wi := inst.newWIContent(t, "pf572: a step that asks its owner", content, nil, nil)
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix": {
			{"do": "envelope", "id": "fix", "outcome": "ask", "question": question,
				"run": []string{"pf step run --label fixwork -- true"}},
			butlerLoopDone("fix"),
		},
		"review": {butlerLoopDone("review")},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi)

	inst.waitWIStatus(t, wi, "paused", 180*time.Second)
	// The parked fix: awaiting the owner, the ask hand-off on record.
	var parked struct {
		Step, Status, Awaiting string
		Handoff                struct{ Status, Body string }
		Questions              []struct{ ID, Text string }
	}
	code, out, errText := pfAs(t, d, "--json", "run", "show", wi)
	if code != 0 || json.Unmarshal([]byte(out), &parked) != nil ||
		parked.Step != "fix" || parked.Status != "needs_owner" || parked.Awaiting != "owner" ||
		parked.Handoff.Status != "ask" || !strings.Contains(parked.Handoff.Body, question) {
		t.Fatalf("parked run: %d %s %s → %+v", code, out, errText, parked)
	}
	// PASK's CLI gate: a park without --question is refused, and a
	// --question on another decision is refused — no ledger entry either way.
	code, out, errText = pfAs(t, d, "--json", "run", "decide", wi, "--park", "--why", "probe", "--expect", "fix@2")
	if code == 0 || !strings.Contains(errText+out, "Expected --question") {
		t.Fatalf("a park without --question: %d %s %s", code, out, errText)
	}
	code, out, errText = pfAs(t, d, "--json", "run", "decide", wi, "--next", "review", "--why", "probe", "--expect", "fix@2", "--question", "x")
	if code == 0 || !strings.Contains(errText+out, "Unexpected --question") {
		t.Fatalf("a --question on --next: %d %s %s", code, out, errText)
	}
	// The park and its question are one operation: exactly one owner
	// message, and the decision cites the step's latest evidence.
	rows := butlerLoopEvidenceRows(t, dir)
	if len(rows) != 1 || rows[0].Label != "fixwork" || rows[0].Step != "fix" {
		t.Fatalf("evidence rows: %+v", rows)
	}
	box := butlerLoopOwnerBox(t, d)
	if len(box) != 1 || box[0]["text"] != question || box[0]["from"] != "butler:default/"+v1Project {
		t.Fatalf("the owner's box: %+v", box)
	}
	ref, _ := box[0]["ref"].(map[string]any)
	if box[0]["id"] != parked.Questions[len(parked.Questions)-1].ID || ref["wi"] != wi {
		t.Fatalf("the question and the mailbox disagree: %+v %+v", parked.Questions, box)
	}
	var park *butlerLoopEntry
	for _, e := range butlerLoopLedger(t, dir) {
		if e.Change.Kind == "decision" && e.Change.Action == "park" {
			park = &e
		}
	}
	if park == nil || len(park.Change.Evidence) != 1 || park.Change.Evidence[0] != rows[0].ID {
		t.Fatalf("the park decision's citations: %+v", park)
	}
	var cited bool
	for _, body := range butlerLoopComments(t, inst, wi) {
		if strings.Contains(body, "→ park") && strings.Contains(body, "证据："+rows[0].ID) {
			cited = true
		}
	}
	if !cited {
		t.Fatalf("no park comment cites evidence %s (%v)", rows[0].ID, butlerLoopComments(t, inst, wi))
	}

	// The question stands once across a host restart.
	d = butlerLoopRestartQuietly(t, d, dir)

	body := func() string {
		raw, err := inst.client.GetWorkItemRaw(wi)
		var item struct{ Content string }
		if err != nil || json.Unmarshal(raw, &item) != nil {
			t.Fatalf("work item %s: %v (%s)", wi, err, raw)
		}
		return item.Content
	}
	before := body()

	// The owner answers: the ack resumes the run, and the reply rides the
	// next dispatch of the parked step as its note.
	code, out, errText = pfAs(t, d, "--json", "msg", "ack", "--id", fmt.Sprint(box[0]["id"]), "--reply", answer, "--project", v1Project)
	if code != 0 {
		t.Fatalf("msg ack: %d %s %s", code, out, errText)
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	ledger := butlerLoopLedger(t, dir)
	butlerLoopWantMoves(t, butlerLoopMoves(ledger), []string{
		"opened",
		"start:fix", "hand:fix", "park:",
		"resumed", "start:fix", "hand:fix",
		"next:review", "start:review", "hand:review", "done:",
	})
	// The owner's answer rode the resumed dispatch as its note: the second
	// fix dispatch's prompt (its round is the spawn ordinal the prompt file
	// is named by) ends with the reply.
	promptN := 0
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "by_step" && row["step"] == "fix" && row["step_n"] == float64(2) {
			n, _ := row["spawn_n"].(float64)
			promptN = int(n)
		}
	}
	prompt, err := os.ReadFile(filepath.Join(dir, "logs", fmt.Sprintf("fakepi-prompt-%d.txt", promptN)))
	if promptN == 0 || err != nil || !strings.HasSuffix(strings.TrimSpace(string(prompt)), answer) {
		t.Fatalf("the owner's answer is not the resumed fix's note (prompt %d): %v (%s)", promptN, err, string(prompt))
	}
	answered := ""
	for _, row := range butlerJournal(t, d) {
		if row["type"] == "owner_answer" && row["text"] == answer {
			answered = fmt.Sprint(row["id"])
		}
	}
	if answered == "" {
		t.Fatalf("the butler never played the owner's answer (journal: %+v)", butlerJournal(t, d))
	}
	// The butler was told to write a ruling back, and the ticket carries it: one line at the end of 已定, with its UTC
	// time and message id, the rest of the body as it was.
	told := false
	for _, row := range butlerJournal(t, d) {
		text, _ := row["text"].(string)
		told = told || row["type"] == "butler_prompt" && strings.Contains(text, "先写回票，再往下派")
	}
	if !told {
		t.Fatal("the butler's handbook does not ask for the ruling to be written back")
	}
	after := body()
	ruling := regexp.MustCompile(`- ` + answer + `（\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ，消息 ` + regexp.QuoteMeta(answered) + `）\n`)
	if len(ruling.FindAllString(after, -1)) != 1 || strings.TrimSpace(ruling.ReplaceAllString(after, "")) != strings.TrimSpace(before) ||
		!strings.Contains(after, "- 正文用中文\n- "+answer) {
		t.Fatalf("the ticket's body after the owner's answer:\n%s", after)
	}
	// The answered question left the owner's unread box.
	for _, row := range butlerLoopOwnerBox(t, d) {
		if read, _ := row["read"].(bool); !read {
			t.Fatalf("the answered question is still unread: %+v", row)
		}
	}
}

// Scenario 6: the completion check refuses --done, the butler has the owed evidence run again, and --done passes.
func TestButlerClosedLoopRefusedDoneRunsTheOwingStepAgain(t *testing.T) {
	forge := butlerLoopNewForge(t, "demo-src")
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: "file://" + forge.bare}})
	butlerLoopLane(t, inst, "steps:\n", "done: [{evidence: loop}]\nsteps:\n",
		"    brief: fix.md\n", "    brief: fix.md\n    owes: [{evidence: loop}]\n")
	wi := inst.newWI(t, "pf637: a refused completion is made good", nil, nil)
	prove := map[string]any{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{"pf step run --label loop -- true"}}
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix": {prove, prove},
		"review": {
			// The commit leaves the evidence of fix behind.
			{"do": "envelope", "id": "review", "outcome": "completed", "run": []string{"cd repos/demo-src && " +
				"git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q --allow-empty -m 'after the evidence'"}},
			butlerLoopDone("review"),
		},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi)

	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{
		"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review",
		"rework:fix", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "done:",
	})
	if run := butlerLoopRunState(t, dir); run.Status != "done" || run.Rework != 1 || run.Step != "review" {
		t.Fatalf("final run: %+v", run)
	}
	rows := butlerLoopEvidenceRows(t, dir)
	if len(rows) != 2 || rows[0].Heads["demo-src"].Head == rows[1].Heads["demo-src"].Head {
		t.Fatalf("evidence rows: %+v, want one at each head", rows)
	}
	want := fmt.Sprintf("完成检查没过，缺 1 项\n- 缺 evidence:loop：最后一次跑在 %.7s，现在是 %.7s\n- 有 wrap_report",
		rows[0].Heads["demo-src"].Head, rows[1].Heads["demo-src"].Head)
	var refused []string
	for _, row := range butlerJournal(t, d) {
		if row["type"] == "done_refused" {
			refused = append(refused, fmt.Sprint(row["detail"]))
		}
	}
	if len(refused) != 1 || !strings.Contains(refused[0], want) {
		t.Fatalf("refusals: %q, want one with %q", refused, want)
	}
	butlerLoopWaitArchived(t, d, wi)
	butlerLoopWakeBytes(t, inst, d, wi, dir, 5)
}

// Scenario 7: rework past the limit waits for the owner, a host restart repeats nothing, and the answer resumes the ticket.
func TestButlerClosedLoopReworkLimitOwnerAnswerAndRestart(t *testing.T) {
	inst := newV1Install(t)
	butlerLoopLane(t, inst, "max_rework: 2", "max_rework: 0")
	wi := inst.newWI(t, "pf604: the rework limit waits for the owner", nil, nil)
	answer := "已确认，再审一次"
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix":    {butlerLoopDone("fix")},
		"review": {butlerLoopFail("review", "缺交付物：补齐验证记录"), butlerLoopDone("review")},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi)

	inst.waitWIStatus(t, wi, "paused", 240*time.Second)
	if run := butlerLoopRunState(t, dir); run.Status != "needs_owner" || run.Awaiting != "owner" || run.Rework != 0 || run.Step != "review" {
		t.Fatalf("run at the rework limit: %+v", run)
	}
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{
		"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
	})
	d = butlerLoopRestartQuietly(t, d, dir)
	d.pf(t, "answer", wi, "--text", answer)
	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{
		"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
		"resumed", "start:review", "hand:review", "done:",
	})
	told := 0
	for _, row := range butlerJournal(t, d) {
		if text, _ := row["text"].(string); row["type"] == "butler_prompt" && strings.Contains(text, answer) {
			told++
		}
	}
	if told != 1 {
		t.Fatalf("the owner's answer reached the ticket butler %d times", told)
	}
	butlerLoopWaitArchived(t, d, wi)
	butlerLoopWakeBytes(t, inst, d, wi, dir, 5)
}

// butlerLoopRestartQuietly restarts the host of a parked run and wants nothing repeated: no ledger entry, dispatch,
// butler prompt or owner question.
func butlerLoopRestartQuietly(t *testing.T, d *v1Daemon, dir string) *v1Daemon {
	t.Helper()
	counts := func(d *v1Daemon) [4]int {
		return [4]int{len(butlerLoopLedger(t, dir)), len(w159Spawns(t, dir, "fakepi.jsonl")), len(butlerJournal(t, d)), len(butlerLoopOwnerBox(t, d))}
	}
	before := counts(d)
	d.stop()
	d = restartSameDaemon(t, d, "parked-restart.log")
	time.Sleep(5 * time.Second)
	if after := counts(d); after != before {
		t.Fatalf("the restart changed the parked run: ledger, spawns, journal, questions %v -> %v", before, after)
	}
	return d
}

// butlerLoopWaitArchived waits until every ticket butler session of wi is archived.
func butlerLoopWaitArchived(t *testing.T, d *v1Daemon, wi string) {
	t.Helper()
	waitUntil(t, 15*time.Second, wi+" ticket butler sessions archived", func() bool {
		paths, _ := filepath.Glob(filepath.Join(d.dataDir, "station", "sessions", "*", "meta.json"))
		found := false
		for _, path := range paths {
			raw, err := os.ReadFile(path)
			var meta struct {
				Archived bool   `json:"archived"`
				Kind     string `json:"kind"`
				Butler   *struct {
					Wi string `json:"wi"`
				} `json:"butler"`
			}
			if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Kind != "butler" || meta.Butler == nil || meta.Butler.Wi != wi {
				continue
			}
			if !meta.Archived {
				return false
			}
			found = true
		}
		return found
	})
}

// butlerLoopWakeBytes compares wake prompts with the handbooks and the lane text.
func butlerLoopWakeBytes(t *testing.T, inst *v1Install, d *v1Daemon, wi, dir string, wantWakes int) {
	t.Helper()
	read := func(name string) string {
		raw, err := os.ReadFile(filepath.Join(inst.root, "workflows", "_butler", name))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	book := read("ticket.md") + "\n\n" + read("common.md")
	lane, err := os.ReadFile(filepath.Join(dir, "lane", "LANE.md"))
	if err != nil {
		t.Fatal(err)
	}
	lanePath := "# " + wi + " — " + filepath.Join(dir, "lane", "LANE.md")
	minBytes, maxBytes, wakes := 0, 0, 0
	for _, row := range butlerJournal(t, d) {
		if row["type"] != "butler_prompt" {
			continue
		}
		text, _ := row["text"].(string)
		wake := strings.TrimPrefix(text, book+"\n\n")
		if strings.HasPrefix(wake, "## 地址簿\n") {
			if strings.Count(text, "## 地址簿") != 1 {
				t.Fatalf("wake prompt address book count: %d", strings.Count(text, "## 地址簿"))
			}
			at := strings.Index(wake, "\n\n{")
			if at < 0 {
				t.Fatalf("wake prompt address book is not followed by its context: %.200q", wake)
			}
			wake = wake[at+2:]
		}
		if !strings.HasPrefix(wake, "{\"hub\":") {
			t.Fatalf("butler prompt is not a wake: %.200q", text)
		}
		if strings.Contains(wake, book) || strings.Contains(wake, string(lane)) || strings.Contains(wake, "\n## ") {
			t.Fatalf("wake prompt repeats handbook or lane text: %.200q", wake)
		}
		if !strings.Contains(wake, `"wi":"`+wi+`"`) {
			t.Fatalf("wake prompt lacks the ticket id: %.300q", wake)
		}
		if !strings.Contains(wake, lanePath) {
			t.Fatalf("wake prompt lacks the frozen lane path: %.300q", wake)
		}
		if wakes == 0 || len(wake) < minBytes {
			minBytes = len(wake)
		}
		if len(wake) > maxBytes {
			maxBytes = len(wake)
		}
		wakes++
	}
	if wakes != wantWakes {
		t.Fatalf("wakes: %d, want %d", wakes, wantWakes)
	}
	old := len(book) + len(lane)
	if maxBytes >= old {
		t.Fatalf("wake prompt %d bytes >= handbook+lane %d", maxBytes, old)
	}
	t.Logf("wake byte comparison: %d wakes, %d..%d bytes vs ticket handbook+lane %d bytes (handbook %d, lane %d)",
		wakes, minBytes, maxBytes, old, len(book), len(lane))
}

// butlerLoopStart boots the session daemon with opts and submits wi (its plan
// already written through butlerLoopPlan), answering its capsule dir.
func butlerLoopStart(t *testing.T, inst *v1Install, wi string, opts ...daemonOpt) (*v1Daemon, string) {
	t.Helper()
	d := newSessionDaemon(t, inst, opts...)
	d.start()
	return d, butlerLoopSubmit(t, d, wi)
}

// butlerLoopSubmit submits wi to a started daemon and answers its capsule dir
// (submitSessionPlan's submit half — the daemon starts once per scenario,
// however many tickets it drives).
func butlerLoopSubmit(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	d.pf(t, "submit", wi)
	dir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	t.Cleanup(func() {
		if t.Failed() {
			for _, e := range fakeJournal(t, dir) {
				t.Logf("step round=%v event=%v exit=%v", e["spawn_n"], e["type"], e["exit_code"])
				if e["type"] == "step_handoff_failed" {
					t.Logf("handoff: %v", e["output"])
				}
			}
			for _, e := range butlerJournal(t, d) {
				t.Logf("butler event=%v %v", e["type"], e["detail"])
			}
		}
	})
	return dir
}
