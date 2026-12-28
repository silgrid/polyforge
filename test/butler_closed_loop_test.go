package test

// The butler's closed loop without a model: a scripted butler calls the real `pf run` verbs against a real station and AIHub,
// and each scenario is judged by its artifacts alone. One top-level test per scenario, as e2e-parallel.sh runs one process per
// test.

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

// project_steps drives the butler persona, by_step the step persona. A `:tool` suffix names a tool step: `pf run <name>`
// instead of `pf agent start --role step`.

func butlerLoopPlan(t *testing.T, inst *v1Install, wi string, byStep map[string][]map[string]any, projectSteps ...string) {
	t.Helper()
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"by_step":       byStep,
		"project_steps": projectSteps,
		"session_turn":  true,
	})
}

func butlerLoopDone(step string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "completed"}
}

// butlerLoopLane edits the vehicle lane's header; edits are old, new pairs.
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

func butlerLoopFail(step, reason string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "fail",
		"output": map[string]any{"back": "fix", "fail_reason": reason}}
}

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

// butlerLoopMoves renders the ledger as one move per entry. A hand-off entry names no step, so the current step is carried
// along.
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

// butlerLoopFakeGH speaks the gh dialect of packages/execution/src/tools/forge.ts. `pr merge` performs a real --no-ff merge on
// the origin, a local bare repo.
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

func (f *butlerLoopForge) daemonEnv() daemonOpt {
	sep := string(os.PathListSeparator)
	return optEnv("PATH="+f.bin+sep+os.Getenv("PATH"), "FAKE_GH_STATE="+f.state)
}

func (f *butlerLoopForge) git(t *testing.T, args ...string) string {
	t.Helper()
	return gitRun(t, f.bare, args...)
}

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
	for i, want := range []butlerLoopHandoff{
		{"fix", "done", 1}, {"review", "fail", 3}, {"fix", "done", 5}, {"review", "done", 7}, {"evidence", "done", 11},
	} {
		got := butlerLoopHandoffs(t, dir)
		if i >= len(got) || got[i] != want {
			t.Fatalf("handoff %d: %+v, want %+v (all: %+v)", i, got[min(i, len(got)-1)], want, got)
		}
	}
	rows := butlerLoopEvidenceRows(t, dir)
	if len(rows) != 1 || rows[0].Label != "loop" || rows[0].Step != "evidence" || rows[0].Exit != 0 {
		t.Fatalf("evidence rows: %+v", rows)
	}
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
	parents := strings.Fields(forge.git(t, "log", "--format=%P", "-1", "main"))
	second := strings.TrimSpace(forge.git(t, "rev-parse", "main^2"))
	verified := rows[0].Heads["demo-src"].Head
	if len(parents) != 2 || second != verified || second == parents[0] {
		t.Fatalf("the merge commit's parents %v (verified head %s)", parents, verified)
	}
	if out := forge.git(t, "branch", "--list", "pf/"+wi); strings.TrimSpace(out) != "" {
		t.Fatalf("the landed branch survived on origin: %q", out)
	}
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
	// A park without --question and a --question on another decision are both refused, with no ledger entry.
	code, out, errText = pfAs(t, d, "--json", "run", "decide", wi, "--park", "--why", "probe", "--expect", "fix@2")
	if code == 0 || !strings.Contains(errText+out, "Expected --question") {
		t.Fatalf("a park without --question: %d %s %s", code, out, errText)
	}
	code, out, errText = pfAs(t, d, "--json", "run", "decide", wi, "--next", "review", "--why", "probe", "--expect", "fix@2", "--question", "x")
	if code == 0 || !strings.Contains(errText+out, "Unexpected --question") {
		t.Fatalf("a --question on --next: %d %s %s", code, out, errText)
	}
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
	// The prompt file is named by the dispatch's round.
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
	// The butler writes the ruling back as one line at the end of 已定 and leaves the rest of the body as it was.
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
	for _, row := range butlerLoopOwnerBox(t, d) {
		if read, _ := row["read"].(bool); !read {
			t.Fatalf("the answered question is still unread: %+v", row)
		}
	}
}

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

func TestButlerClosedLoopReworkLimitOwnerAnswerAndRestart(t *testing.T) {
	inst := newV1Install(t)
	butlerLoopLane(t, inst, "max_rework: 2", "max_rework: 1")
	wi := inst.newWI(t, "pf604: the rework limit waits for the owner", nil, nil)
	answer := "已确认，再审一次"
	butlerLoopPlan(t, inst, wi, map[string][]map[string]any{
		"fix":    {butlerLoopDone("fix"), butlerLoopDone("fix")},
		"review": {butlerLoopFail("review", "red one"), butlerLoopFail("review", "缺交付物：补齐验证记录"), butlerLoopDone("review")},
	}, "fix", "review")
	t.Cleanup(func() { killOrphans(wi) })
	d, dir := butlerLoopStart(t, inst, wi)

	inst.waitWIStatus(t, wi, "paused", 240*time.Second)
	if run := butlerLoopRunState(t, dir); run.Status != "needs_owner" || run.Awaiting != "owner" || run.Rework != 1 || run.Step != "review" {
		t.Fatalf("run at the rework limit: %+v", run)
	}
	parked := []string{
		"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "rework:fix",
	}
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), parked)
	if got := len(butlerLoopHandoffs(t, dir)); got != 4 {
		t.Fatalf("handoffs: %d, want the four scripted ones", got)
	}
	if comments := strings.Join(butlerLoopComments(t, inst, wi), "\n"); strings.Count(comments, "→ rework fix") != 2 {
		t.Fatalf("want 2 rework comments:\n%s", comments)
	}
	d = butlerLoopRestartQuietly(t, d, dir)
	d.pf(t, "answer", wi, "--text", answer)
	inst.waitWIStatus(t, wi, "done", 240*time.Second)
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), append(parked, "resumed", "start:review", "hand:review", "done:"))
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
	butlerLoopWakeBytes(t, inst, d, wi, dir, 7)
}

func butlerLoopRestartQuietly(t *testing.T, d *v1Daemon, dir string) *v1Daemon {
	t.Helper()
	before := butlerLoopCounts(t, d, dir)
	d.stop()
	d = restartSameDaemon(t, d, "parked-restart.log")
	butlerLoopWantStill(t, d, dir, before)
	return d
}

func butlerLoopCounts(t *testing.T, d *v1Daemon, dir string) [4]int {
	t.Helper()
	return [4]int{len(butlerLoopLedger(t, dir)), len(w159Spawns(t, dir, "fakepi.jsonl")), len(butlerJournal(t, d)), len(butlerLoopOwnerBox(t, d))}
}

// Every wake writes a journal line, so unchanged counts past the wake window mean that nothing woke.
func butlerLoopWantStill(t *testing.T, d *v1Daemon, dir string, before [4]int) {
	t.Helper()
	time.Sleep(5 * time.Second)
	if after := butlerLoopCounts(t, d, dir); after != before {
		t.Fatalf("the parked run did not stay still: ledger, spawns, journal, questions %v -> %v", before, after)
	}
}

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
	lanePath := "# " + wi + " — " + filepath.Join(d.capsuleDir(wi), "lane", "LANE.md")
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

func butlerLoopStart(t *testing.T, inst *v1Install, wi string, opts ...daemonOpt) (*v1Daemon, string) {
	t.Helper()
	d := newSessionDaemon(t, inst, opts...)
	d.start()
	return d, butlerLoopSubmit(t, d, wi)
}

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
