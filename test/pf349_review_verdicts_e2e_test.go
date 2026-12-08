// carries: packages/pf-engine/src/driver/*, packages/pf-station/src/step/*, packages/pf-cli/src/verbs/step/*
// carries: workflows/develop/*, workflows/_shared/steps/*, workflows/_shared/skills/*, workflows/_shared/scripts/*
// carries: packages/pf-station/src/engine/stepmark.ts, internal/aihub/core/attrs.go

package test

// pf349_review_verdicts_e2e_test.go: the develop review's three verdicts
// end to end through the real station and the fake harness, the scripted
// review and fixup agents running the real pre-written lines their texts
// name (facts.py brief, review.py run and record, facts.py fixup under
// pf step heavy):
//
//   - review #1 redoes: its record names a ruling finding with a
//     reproduced run, review.py record allows only `fail`, the lane goes
//     back to build (rewind 1);
//   - review #2 asks a fixup scoped to NOTES.md; the fixup step's fix also
//     touches answer.txt, facts.py fixup exits 1 (out of scope) and the
//     fixup hands off `fail`: back to build (rewind 2);
//   - review #3 asks a fixup again; the fixup commits its test red, then
//     the fix inside the scope, lists the test in the change analysis,
//     facts.py fixup exits 0 and its done is accepted; sync starts from the
//     fixup's heads, verification runs the fix's test with the analysis,
//     and the lane lands.

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
)

const (
	pf349BriefLine  = `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" brief --json --out artifacts/facts/brief.json`
	pf349RecordLine = `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/review.py" record --fixup-max 5 --json --out artifacts/review/record.json`
	pf349FixupLine  = `pf step heavy -- "$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" fixup --json --out artifacts/fixup/facts/demo.json`
	pf349FastLine   = `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --repo demo --phase fast --json --out artifacts/fixup/fast-checks/demo.json`
)

// pf349Run is review.py run for one id, the command a shell line in the task repo.
func pf349Run(id, expect, cmd string) string {
	return `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/review.py" run --id ` + id + ` --expect ` + shellQuote(expect) + ` -- sh -c ` + shellQuote("cd repos/demo && "+cmd)
}

// pf349Record writes artifacts/review.json: AC1 passed by its run, one blocking finding F<n>.
func pf349Record(round int, verdict string, n int, class, scope string) string {
	rec := map[string]any{
		"schema": "pf-review/1", "round": round, "verdict": verdict,
		"acceptance": []map[string]any{{"ac_id": "AC1", "result": "pass", "evidence": "artifacts/review/runs/AC1.json"}},
		"findings": []map[string]any{{"id": n, "severity": "blocking", "class": class, "where": "NOTES.md:1",
			"detail": "the notes miss what the brief asks", "expected": "the grep finds it",
			"evidence": fmt.Sprintf("artifacts/review/runs/F%d.json", n), "fix_scope": []string{scope}}},
		"documents": []string{"NOTES.md"},
	}
	raw, _ := json.Marshal(rec)
	return "printf '%s' " + shellQuote(string(raw)) + " > artifacts/review.json"
}

// pf349Review is the scripted review: the brief, AC1's run, the finding's
// reproduced run, the record and its check; the hand-off as the check names.
func pf349Review(round int, verdict string, n int, class, grep string) map[string]any {
	act := map[string]any{"do": "envelope", "id": "review", "keep_record": true, "no_started_at": true,
		"run": []string{pf349BriefLine,
			pf349Run("AC1", "ANSWER-PASS", "sh tests/answer.sh"),
			pf349Run(fmt.Sprintf("F%d", n), "the grep finds it", "grep -q "+shellQuote(grep)+" NOTES.md"),
			pf349Record(round, verdict, n, class, "NOTES.md"),
			pf349RecordLine},
	}
	switch verdict {
	case "fixup":
		act["outcome"] = "fixup"
		act["output"] = map[string]any{"summary": "fixup: one finding to fix in place"}
	default:
		act["outcome"] = "completed"
		act["output"] = map[string]any{"verdict": "fail", "fail_reason": "redo: a ruling finding", "summary": "redo"}
	}
	return act
}

// pf349Fixup is the scripted fixup: the finding's test committed red, the
// fix, the unit and the analysis entry, then the two lines; done on a
// green facts line, else fail.
func pf349Fixup(n int, grep, fix string) map[string]any {
	id := fmt.Sprintf("F%d", n)
	test := fmt.Sprintf("tests/fix%d.sh", n)
	unit := `cd repos/demo && mkdir -p tests && printf '#!/bin/sh\ngrep -q ` + grep + ` NOTES.md && echo FIX-PASS\n' > ` + test + ` && ` +
		`git add -A && ` + w374Commit + ` -m '` + id + `: test (red)' && T=$(git rev-parse HEAD) && ! sh ` + test + ` && ` +
		fix + ` && git add -A && ` + w374Commit + ` -m '` + id + `: fix' && C=$(git rev-parse HEAD) && sh ` + test + ` && cd ../.. && ` +
		`mkdir -p artifacts/fixup && printf '[{"id":"` + id + `","test_commit":"%s","impl_commit":"%s","run":{"repo":"demo","cwd":".","argv":["sh","` + test + `"]},"marker":"^FIX-PASS$"}]' "$T" "$C" > artifacts/fixup/units.json && ` +
		`python3 -I -c ` + shellQuote(`import json; p="artifacts/build/change-analysis.json"; a=json.load(open(p)); a.setdefault("tests", []).append({"id": "`+id+`", "repo": "demo", "file": "`+test+`", "argv": ["sh", "`+test+`"], "marker": "^FIX-PASS$", "why": "pins the fix of `+id+`", "evidence": "the review finding"}); json.dump(a, open(p, "w"))`)
	route := `python3 -I -c ` + shellQuote(`import json; r=json.load(open("artifacts/fixup/facts/demo.json")); json.dump({"verdict": r["verdict"], "fail_reason": r["summary"], "summary": r["summary"]}, open("artifacts/fixup-out.json", "w"))`)
	return map[string]any{"do": "envelope", "id": "fixup", "outcome": "completed", "output_file": "artifacts/fixup-out.json", "no_started_at": true,
		"run": []string{unit, pf349FastLine, pf349FixupLine, route}}
}

func TestPF349ReviewVerdictsEndToEnd(t *testing.T) {
	x, wi, branch := newW374World(t, w374TicketNoStop)
	inst, w := x.inst, x.w
	inst.setPlanFull(t, wi, []map[string]any{
		// 1. build: the plan, u1 red then green
		buildAction(append([]string{x.planFiles()}, w374Build("u1 red then green")...)),
		// 2. review #1: a ruling finding — redo (rewind 1)
		pf349Review(1, "redo", 1, "ruling", "42"),
		// 3. build: the notes, in its write set
		buildAction([]string{`cd repos/demo && printf 'Notes.\n' > NOTES.md && git add -A && ` + w374Commit + ` -m 'u1: notes'`,
			w374Output("u1; notes written (review s2#1)")}),
		// 4. review #2: fixup scoped to NOTES.md
		pf349Review(2, "fixup", 1, "bug", "42"),
		// 5. fixup: the fix also rewrites answer.txt — out of scope: fail (rewind 2)
		pf349Fixup(1, "42", `printf 'Notes. The answer is 42.\n' > NOTES.md && printf '42\nthe answer\n' > answer.txt`),
		// 6. build, sent back a second time: checks its premises, then states
		// why it changes nothing more
		buildAction(append(premisesRun(), w374Output("u1; the fixup left its scope, nothing to change in build (fixup s5)"))),
		// 7. review #3: fixup again, a new finding
		pf349Review(3, "fixup", 2, "bug", "u1"),
		// 8. fixup: inside the scope, done
		pf349Fixup(2, "u1", `printf 'Notes. The answer is 42 (u1).\n' > NOTES.md`),
		// 9-12. sync from the fixup's heads, verification, publish, merge
		x.syncAction(),
		verifyAction(map[string]any{"verdict": "pass", "summary": "light verification passed"}),
		x.publishAction(branch),
		x.mergeAction(),
	}, nil)
	d := startDeliverDaemon(t, inst, w, wi)
	waitWorkflowStatus(t, d, wi, "completed", 600*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	capDir := d.capsuleDir(wi)

	ledger := w374Ledger(t, capDir)
	statuses := func(step string) []string {
		var out []string
		for _, h := range stepcall.StepHandoffs(ledger, step) {
			out = append(out, h.Handoff.Status)
		}
		return out
	}
	if got := strings.Join(statuses("review"), " "); got != "fail fixup fixup" {
		t.Fatalf("SYMPTOM: review's hand-offs: want redo (fail), then two fixups, got %q", got)
	}
	if got := strings.Join(statuses("fixup"), " "); got != "fail done" {
		t.Fatalf("SYMPTOM: fixup's hand-offs: want the out-of-scope fail, then done, got %q", got)
	}
	fmt.Println("PASS P1 review's three verdicts: redo, fixup, fixup; fixup failed out of scope, then done")

	if got := w374RunExits(t, capDir, pf349RecordLine); len(got) != 3 || got[0] != 0 || got[1] != 0 || got[2] != 0 {
		t.Fatalf("SYMPTOM: every review record must hold (exit 0): %v", got)
	}
	if got := w374RunExits(t, capDir, pf349FixupLine); len(got) != 2 || got[0] != 1 || got[1] != 0 {
		t.Fatalf("SYMPTOM: facts.py fixup must refuse the out-of-scope fix (1), then pass (0): %v", got)
	}
	f1 := w374ReadJSON(t, filepath.Join(capDir, "artifacts", "review", "runs", "F2.json"))
	if det, _ := f1["details"].(map[string]any); det == nil || det["reproduced"] != true {
		t.Fatalf("SYMPTOM: the finding's run must have failed twice alike: %v", f1)
	}
	fmt.Println("PASS P2 the record check, the reproduced evidence and the fixup facts ran as written")

	x2 := readExecution(t, capDir)
	if n, _ := x2.RewindStats["count"].(float64); n != 2 {
		t.Fatalf("SYMPTOM: two charged rewinds (review's redo, the out-of-scope fixup), got %v", x2.RewindStats)
	}
	if st := x2.Steps["fixup"]; st == nil || st.Status != "done" {
		t.Fatalf("SYMPTOM: the fixup step ends done, got %+v", st)
	}
	checks := strings.Fields(v1ReadString(filepath.Join(capDir, "artifacts", "sync-checks.log")))
	if len(checks) != 1 || checks[0] != "fixed" {
		t.Fatalf("SYMPTOM: sync's check must start from the fixup's heads, got %v", checks)
	}
	fmt.Println("PASS P3 two rewinds; sync started from the fixup's heads; the lane landed")

	hub, local := pf349HubSteps(t, inst, wi), pf349LocalSteps(t, d, wi)
	if hub != local || !strings.Contains(hub, "review:rewind") || !strings.Contains(hub, "review:fixup") || !strings.Contains(hub, "fixup:rewind") {
		t.Fatalf("SYMPTOM: the AIHub's step marks must replay the driver's events:\n hub   %s\n local %s", hub, local)
	}
	fmt.Println("PASS P4 the AIHub's attrs_written step marks replay the driver's steps and outcomes:", hub)
}

// pf349HubSteps replays the step history from the AIHub's events alone: each
// current_step mark's last ending, then the step it starts.
func pf349HubSteps(t *testing.T, inst *v1Install, wi string) string {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	rows, err := db.Query(`SELECT COALESCE(json_extract(payload,'$.value'),'null') FROM wi_events
		WHERE work_item_id=?1 AND event_type='attrs_written' AND json_extract(payload,'$.key')='current_step' ORDER BY id`, wi)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var v struct {
			Step string `json:"step"`
			Last *struct {
				Step    string `json:"step"`
				Outcome string `json:"outcome"`
				EndedAt string `json:"ended_at"`
			} `json:"last"`
		}
		if err := json.Unmarshal([]byte(raw), &v); err != nil || v.Step == "" {
			t.Fatalf("a step mark event without its value: %q (%v)", raw, err)
		}
		if v.Last != nil {
			out = append(out, v.Last.Step+":"+v.Last.Outcome)
		}
		out = append(out, ">"+v.Step)
	}
	return strings.Join(out, " ")
}

// pf349LocalSteps is the same history read from the driver's own events, up
// to the last step's start (no later mark carries how that one ended).
func pf349LocalSteps(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	var out []string
	pending := ""
	for _, e := range d.eventsOf(t, wi) {
		var b map[string]any
		_ = json.Unmarshal(e.Body, &b)
		str := func(k string) string { s, _ := b[k].(string); return s }
		ended := ""
		switch e.Kind {
		case "step_started":
			if pending != "" {
				out = append(out, pending)
				pending = ""
			}
			out = append(out, ">"+str("step"))
		case "step_done":
			ended = str("step") + ":done"
			if str("status") == "fixup" {
				ended = str("step") + ":fixup"
			}
		case "owner_waived":
			ended = str("gate") + ":done"
		case "step_failed":
			ended = str("step") + ":fail"
		case "terminal":
			if str("gate") != "" {
				ended = str("gate") + ":fail"
			}
		case "rewind":
			ended = str("gate") + ":rewind"
		case "owner_rewind":
			ended = str("from") + ":rewind"
		}
		if ended != "" {
			pending = ended
		}
	}
	return strings.Join(out, " ")
}

// TestPF349Kill9AfterFixupVerdictRunsTheFixup: the station is SIGKILLed
// right after review's fixup hand-off settled (crash point
// driver.settled:review); the restart dispatches the fixup step — the
// pass's own write left it pending — instead of skipping it, review is not
// dispatched again, and the lane lands.
func TestPF349Kill9AfterFixupVerdictRunsTheFixup(t *testing.T) {
	x, wi, branch := newW374World(t, w374TicketNoStop)
	inst, w := x.inst, x.w
	inst.setPlanFull(t, wi, []map[string]any{
		buildAction(append([]string{x.planFiles()}, w374Build("u1 red then green")...)),
		pf349Review(1, "fixup", 1, "bug", "u1"),
		pf349Fixup(1, "u1", `printf 'Notes (u1).\n' > NOTES.md`),
		x.syncAction(),
		verifyAction(map[string]any{"verdict": "pass", "summary": "light verification passed"}),
		x.publishAction(branch),
		x.mergeAction(),
	}, nil)
	d := armed(newV1Daemon(t, inst, w.daemonEnv()), "driver.settled:review")
	d.start()
	t.Cleanup(func() { killOrphans(wi) })
	d.pfAnyExit("submit", wi)
	d.waitCrashed(180 * time.Second)

	d2 := d.restarted()
	w.daemonEnv()(d2)
	d2.start()
	waitWorkflowStatus(t, d2, wi, "completed", 600*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	capDir := d2.capsuleDir(wi)
	ledger := w374Ledger(t, capDir)
	if n := len(stepcall.StepHandoffs(ledger, "review")); n != 1 {
		t.Fatalf("SYMPTOM: review handed off %d times across the crash, want once", n)
	}
	if hs := stepcall.StepHandoffs(ledger, "fixup"); len(hs) != 1 || hs[0].Handoff.Status != "done" {
		t.Fatalf("SYMPTOM: the restart must dispatch the fixup step once, to done: %+v", hs)
	}
	if st := readExecution(t, capDir).Steps["fixup"]; st == nil || st.Status != "done" {
		t.Fatalf("SYMPTOM: the fixup step ends done, not skipped: %+v", st)
	}
	fmt.Println("PASS K1 killed after the fixup verdict settled: the restart ran the fixup, the lane landed")
}
