// carries: workflows/rehearse/*, workflows/_shared/scripts/rehearsal.py, workflows/_shared/scripts/pfstep/knownred.py, workflows/_shared/scripts/pfstep/landings.py

package test

// pf360_rehearse_lane_e2e_test.go: the release rehearsal lane end to end
// through the real aihub and the real daemon, its three agent steps played
// by fakepi — each step's scripted agent runs the skill's pre-written
// command lines verbatim (`rehearsal.py run`, `handoff` — again while it
// answers 3 — and `close`) from the capsule's lane snapshot under the
// daemon's PF_PYTHON, registers the hub writes with the skill's `pf step
// hub batch` / `wrap-attrs` lines and hands off. The repository declares a
// fake rehearsal (.polyforge/rehearsal.json, requiring release-env): its
// check `stage` fails at any commit that carries a file named broken; it
// declares release-env in .polyforge/capabilities.json, which the host has
// once its workspace clone carries release.ok. Every rehearsal is filed by
// the test as a person would, its rehearsal_start attrs naming the trigger.
//
//   - rehearsal 1 (environment), green at main's head, the record carrying
//     the commit and the fingerprint it was filed with;
//   - three develop landings, the second adding broken, the third touching
//     a release path: rehearsal 2 (release_paths) — red, it records main's
//     head, bisects `stage` to the breaking landing and files one urgent fix
//     ticket claimed for its reporter, `stage` its known red (source l3);
//     the release gate's known-red rule (release.py) refuses;
//   - the fix ticket lands (done, its commit removing broken): rehearsal 3
//     (fix_landed), green, the known red settled fixed, the release gate's
//     rule passes again.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF360RehearseLaneEndToEnd$' -count=1 -v -timeout 20m

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
	"github.com/silgrid/polyforge/internal/common/api"
)

// pf360Rehearse is the repository's declared rehearsal: checks verify and
// stage, stage failing at a commit carrying broken; --rerun names checks.
const pf360Rehearse = `#!/bin/sh
set -u
checks=verify,stage
[ "${1:-}" = --rerun ] && checks=$2
status=green code=0 out= sep=
for c in $(echo "$checks" | tr , ' '); do
  st=pass
  if [ "$c" = stage ] && git cat-file -e "$PF_REHEARSAL_COMMIT:broken" 2> /dev/null; then st=fail status=red code=1; fi
  out="$out$sep{\"name\":\"$c\",\"status\":\"$st\"}" sep=,
done
printf '{"schema":"pf-rehearsal-result/1","commit":"%s","assembled_commit":"%s","version":"1.0.0-rc.1","status":"%s","checks":[%s]}\n' \
  "$PF_REHEARSAL_COMMIT" "$PF_REHEARSAL_COMMIT" "$status" "$out" > "$PF_REHEARSAL_OUT"
echo "rehearsed $checks at $PF_REHEARSAL_COMMIT: $status" >> "$REHEARSAL_LOG"
exit $code
`

// pf360Step is the scripted rehearse agent's glue (python3, on the fake bin
// dir as pf360-step): the skill's command lines as written, the hub writes
// registered with the skill's own lines, the summary left for fakepi.
const pf360Step = `#!/usr/bin/env python3
import json, os, subprocess, sys

ART = "artifacts/rehearse"
ROUND = os.environ.get("PF_ROUND", "")

def load(name):
    p = os.path.join(ART, name)
    if not os.path.exists(p):
        return None
    with open(p) as f:
        return json.load(f)

def write(name, obj):
    os.makedirs(ART, exist_ok=True)
    with open(os.path.join(ART, name), "w") as f:
        json.dump(obj, f)

def run(line):
    return subprocess.run(line, shell=True).returncode

def must(line):
    rc = run(line)
    if rc != 0:
        raise SystemExit("%s: exit %d" % (line, rc))

def fresh(name):
    r = load(name)
    return r is not None and r.get("round") == ROUND

def rehearse():
    if not fresh("run.json"):
        run('"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" run --json --out artifacts/rehearse/run.json')
    r = load("run.json")
    if r["exit_code"] != 0:
        raise SystemExit("run exit %d: %s" % (r["exit_code"], r["summary"]))
    write("rehearse-output.json", {"summary": r["summary"]})

def settle():
    line = '"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" handoff --run artifacts/rehearse/run.json --ops-out artifacts/rehearse/settle-ops.json --decision-out artifacts/rehearse/decision.json --json --out artifacts/rehearse/settle.json'
    for _ in range(30):
        if run(line) != 3:
            break
    s = load("settle.json")
    if s["exit_code"] != 0:
        raise SystemExit("handoff exit %d: %s" % (s["exit_code"], s["summary"]))
    must("pf step hub batch @artifacts/rehearse/settle-ops.json")
    write("settle-output.json", {"summary": s["summary"]})

def close():
    run('"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" close --run artifacts/rehearse/run.json --decision artifacts/rehearse/decision.json --handoff artifacts/rehearse/settle.json --calls runtime-state/step-calls.jsonl --record-out artifacts/rehearse/record.json --json --out artifacts/rehearse/close.json')
    c = load("close.json")
    if c["exit_code"] != 0:
        raise SystemExit("close exit %d: %s" % (c["exit_code"], c["summary"]))
    must("pf step hub wrap-attrs rehearsal @artifacts/rehearse/record.json")
    write("close-output.json", {"summary": c["summary"]})

{"rehearse": rehearse, "settle": settle, "close": close}[sys.argv[1]]()
`

// pf360Gate replays the release gate's known-red rule (release.py's
// known_red_verdict) over a hub list's items: one JSON line {ok, blocking}.
const pf360Gate = `import datetime, json, sys
sys.path.insert(0, sys.argv[1])
import release
items = json.load(open(sys.argv[2]))
v = release.known_red_verdict(items, "main", datetime.datetime.now(datetime.timezone.utc))
print(json.dumps({"ok": v["ok"], "blocking": [e["wi"] for e in v["blocking"]]}))
`

func newPF360World(t *testing.T) (*w404World, string) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed (the lane's scripts and the scripted agent's glue need it)")
	}
	dw := newDeliverWorld(t)
	w := &w404World{deliverWorld: dw, calls: filepath.Join(dw.root, "docker.log")}
	w.origin = dw.origin("demo")
	w.seed = filepath.Join(dw.root, "seed-demo")
	for name, body := range map[string]string{"pf360-step": pf360Step, "docker": "#!/bin/sh\necho 0.0\n"} {
		if err := os.WriteFile(filepath.Join(dw.bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	contract := `{"contract": 1, "run": {"command": ["sh", "rehearse.sh"], "timeout_minutes": 10},
 "rerun": {"command": ["sh", "rehearse.sh", "--rerun"]}, "release_paths": ["tools/**"], "requires": ["release-env"], "daily_after": "23:59"}`
	caps := `{"format": "pf-capabilities/1", "capabilities": [{"id": "release-env", "label": "release", "check": "test -f release.ok"}]}`
	w.write(map[string]string{".polyforge/rehearsal.json": contract, ".polyforge/capabilities.json": caps, "rehearse.sh": pf360Rehearse})
	gitRun(t, w.seed, "add", "-A")
	gitRun(t, w.seed, "commit", "-q", "-m", "declare the release rehearsal")
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/main")
	w.inst = newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo", URL: w.origin}})
	w.inst.keepDeliver = true
	return w, filepath.Join(dw.root, "rehearsals.log")
}

// pf360File files one rehearsal draft the way a person would, its
// rehearsal_start naming trigger at main's head; it answers the work item.
func pf360File(t *testing.T, w *w404World, trigger string) string {
	t.Helper()
	head := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	start := map[string]any{"trigger": trigger, "env_fingerprint": "fp-pf360", "repo": "demo", "head": head}
	raw, err := w.inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: "pf360 rehearsal (" + trigger + ")",
		BundleName: strPtr("rehearse"), Exclusive: true, Attrs: map[string]any{"rehearsal_start": start}})
	if err != nil {
		t.Fatalf("file the rehearsal: %v", err)
	}
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil || item.ID == "" {
		t.Fatalf("the created rehearsal: %v %s", err, raw)
	}
	return item.ID
}

func pf360Action(step string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "completed", "run": []string{"pf360-step " + step},
		"output_file": "artifacts/rehearse/" + step + "-output.json", "intent_file": "artifacts/rehearse/" + step + "-intent.json"}
}

// pf360Run files one rehearsal for trigger, plays its three steps and waits
// for its wrap; it answers the rehearsal.
func pf360Run(t *testing.T, w *w404World, d *v1Daemon, trigger string) string {
	t.Helper()
	r := pf360File(t, w, trigger)
	w.inst.trackWI(r)
	t.Cleanup(func() { killOrphans(r) })
	w.inst.setPlanFull(t, r, []map[string]any{pf360Action("rehearse"), pf360Action("settle"), pf360Action("close")}, nil)
	if code, out, errOut := w.filer(t, d, "submit", r); code != 0 {
		t.Fatalf("pf submit %s: exit %d\n%s\n%s", r, code, out, errOut)
	}
	waitWorkflowStatus(t, d, r, "completed", 600*time.Second)
	w.inst.waitWIStatus(t, r, "done", 60*time.Second)
	return r
}

// pf360Done lands a work item the way its lane ends it: ready, claimed by
// another machine, wrapping, done.
func pf360Done(t *testing.T, w *w404World, id string) {
	t.Helper()
	got, err := w.inst.client.GetWorkItem(id)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status == "draft" {
		if _, err := w.inst.client.TransitionWorkItem(id, api.TransitionRequest{From: "draft", To: "ready"}); err != nil {
			t.Fatal(err)
		}
	}
	sid := strings.Repeat("ab", 32)
	restore := pf468AnyHost(t, w.inst)
	_, err = w.inst.client.SessionClaim(api.SessionClaimRequest{WorkItemID: id, SessionID: sid, MachineID: "pf360-fixer"})
	restore()
	if err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	for _, st := range []string{api.StatusWrapping, api.StatusDone} {
		if err := w.inst.client.SessionEnd(id, api.SessionEndRequest{SessionID: sid, Status: st}); err != nil {
			t.Fatalf("%s %s: %v", st, id, err)
		}
	}
}

func pf360Record(t *testing.T, w *w404World, r string) map[string]any {
	t.Helper()
	got, err := w.inst.client.GetWorkItem(r)
	if err != nil {
		t.Fatal(err)
	}
	rec, _ := got.Attrs["rehearsal"].(map[string]any)
	if rec == nil {
		t.Fatalf("%s carries no rehearsal record: %v", r, got.Attrs)
	}
	return rec
}

// pf360GateOK replays the release gate's known-red rule over the hub's
// items carrying a known red of main.
func pf360GateOK(t *testing.T, w *w404World) (bool, []any) {
	t.Helper()
	raw, err := w.inst.client.ListWorkItemsFilteredRaw(aihubclient.WorkItemFilter{Project: v1Project, Attrs: []string{"known_red.branch:main"}, Limit: 1000})
	if err != nil {
		t.Fatal(err)
	}
	var page struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		t.Fatal(err)
	}
	items := filepath.Join(w.root, "known-reds.json")
	b, _ := json.Marshal(page.Items)
	if err := os.WriteFile(items, b, 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("python3", "-I", "-c", pf360Gate, filepath.Join(v1Root(t), "workflows", "_shared", "scripts"), items).CombinedOutput()
	if err != nil {
		t.Fatalf("the release gate's rule: %v\n%s", err, out)
	}
	var v struct {
		OK       bool  `json:"ok"`
		Blocking []any `json:"blocking"`
	}
	if err := json.Unmarshal(out, &v); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	return v.OK, v.Blocking
}

func TestPF360RehearseLaneEndToEnd(t *testing.T) {
	w, log := newPF360World(t)
	sep := string(os.PathListSeparator)
	d := newV1Daemon(t, w.inst, optEnv("PATH="+w.bin+sep+v1BinDir+sep+os.Getenv("PATH"), "FAKE_GH_STATE="+w.state, "FAKE_GH_ORIGINS="+w.root,
		"REHEARSAL_LOG="+log, "GIT_COMMITTER_NAME=pf-e2e", "GIT_COMMITTER_EMAIL=pf-e2e@invalid", "GIT_AUTHOR_NAME=pf-e2e", "GIT_AUTHOR_EMAIL=pf-e2e@invalid"))
	d.start()
	clone := filepath.Join(d.workspace, ".repo", "demo")
	gitRun(t, "", "clone", "-q", w.origin, clone)

	// --- the clone carries release.ok: the host has release-env
	if err := os.WriteFile(filepath.Join(clone, "release.ok"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// --- rehearsal 1: green at main's head
	head1 := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	r1 := pf360Run(t, w, d, "environment")
	rec := pf360Record(t, w, r1)
	repo, _ := rec["repos"].(map[string]any)["demo"].(map[string]any)
	got, _ := w.inst.client.GetWorkItem(r1)
	start, _ := got.Attrs["rehearsal_start"].(map[string]any)
	if rec["result"] != "green" || rec["trigger"] != "environment" || repo["commit"] != head1 || repo["result"] != "green" ||
		repo["env_fingerprint"] == "" || repo["env_fingerprint"] != start["env_fingerprint"] {
		t.Fatalf("the first rehearsal (environment): green at main's head, the fingerprint it was filed with recorded: %v\n%v", rec, got.Attrs)
	}
	fmt.Println("PASS R1 the first rehearsal on a host with release-env (environment); green, the commit and fingerprint recorded")

	// --- rehearsal 2: three landings, the second breaks stage, the third
	// touches a release path
	w.land("pa", "", map[string]string{"a.txt": "a\n"})
	culprit, _, breaking := w.land("pb", "", map[string]string{"broken": "x\n"})
	w.land("pc", "", map[string]string{"tools/release.txt": "c\n"})
	head2 := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	r2 := pf360Run(t, w, d, "release_paths")
	rec = pf360Record(t, w, r2)
	repo, _ = rec["repos"].(map[string]any)["demo"].(map[string]any)
	if rec["result"] != "red" || rec["trigger"] != "release_paths" || repo["commit"] != head2 || repo["from"] != head1 ||
		!strings.Contains(fmt.Sprint(rec["culprits"]), breaking) {
		t.Fatalf("the red rehearsal (release_paths) records main's head, its range from the last green one, and the culprit: %v", rec)
	}
	cap2 := d.capsuleDir(r2)
	files := w404Made(t, cap2, "settle", stepcall.HubFile)
	if len(files) != 1 {
		ops, _ := os.ReadFile(filepath.Join(cap2, "artifacts", "rehearse", "settle-ops.json"))
		t.Fatalf("one fix ticket filed by settle's registered hub write: %+v\n%s", files, ops)
	}
	fixRef := files[0].Ref
	ticket, err := w.inst.client.GetWorkItem(fixRef)
	if err != nil {
		t.Fatal(err)
	}
	culpritWI, err := w.inst.client.GetWorkItem(culprit)
	if err != nil {
		t.Fatal(err)
	}
	kr, _ := ticket.Attrs["known_red"].(map[string]any)
	tests, _ := kr["tests"].([]any)
	if ticket.Priority != "urgent" || kr["source"] != "l3" || kr["state"] != "open" || kr["category"] != "attributed" || len(tests) != 1 ||
		tests[0].(map[string]any)["unit"] != "stage" || tests[0].(map[string]any)["command"] != "l3" ||
		fmt.Sprint(ticket.Attrs["claim_for"]) != fmt.Sprint(map[string]any{"user": culpritWI.Reporter, "reason": "fixes:" + culprit}) {
		t.Fatalf("the fix ticket: urgent, claimed for the culprit's reporter, stage its l3 known red: %+v", ticket)
	}
	if fmt.Sprint(rec["fix_tickets"]) != "["+fixRef+"]" {
		t.Fatalf("the record names the fix ticket: %v", rec)
	}
	if ok, blocking := pf360GateOK(t, w); ok || fmt.Sprint(blocking) != "["+ticket.Slug+"]" {
		t.Fatalf("the release gate refuses while the rehearsal's known red is open: ok %v blocking %v", ok, blocking)
	}
	reruns, _ := os.ReadFile(log)
	if !strings.Contains(string(reruns), "rehearsed stage at") {
		t.Fatalf("the red was re-run with the declared rerun: %s", reruns)
	}
	fmt.Println("PASS R2 a rehearsal after a landing on a release path; red: bisected to the breaking landing, an urgent fix ticket for its reporter, the red a known red the release gate refuses")

	// --- rehearsal 3: the fix lands; one more (fix_landed), green
	w.direct("remove the broken file ("+ticket.Slug+")", map[string]string{}, "broken")
	pf360Done(t, w, fixRef)
	r3 := pf360Run(t, w, d, "fix_landed")
	rec = pf360Record(t, w, r3)
	if rec["result"] != "green" || rec["trigger"] != "fix_landed" || !strings.Contains(fmt.Sprint(rec["known_red"]), "fixed:["+ticket.Slug+"]") {
		t.Fatalf("the rehearsal after the fix (fix_landed) is green and settles the known red: %v", rec)
	}
	ticket, _ = w.inst.client.GetWorkItem(fixRef)
	if kr, _ := ticket.Attrs["known_red"].(map[string]any); kr["state"] != "fixed" {
		t.Fatalf("the known red settled fixed on its ticket: %v", ticket.Attrs["known_red"])
	}
	if ok, blocking := pf360GateOK(t, w); !ok {
		t.Fatalf("the release gate passes once the known red is fixed: %v", blocking)
	}
	fmt.Println("PASS R3 the fix landed: a rehearsal (fix_landed); green, the known red settled fixed, the release gate passes")
}
