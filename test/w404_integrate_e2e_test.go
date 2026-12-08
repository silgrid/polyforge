// carries: workflows/integrate/*, workflows/_shared/scripts/integrate.py, workflows/_shared/scripts/gate.py, workflows/_shared/scripts/land.py, workflows/_shared/scripts/pfstep/integration.py, workflows/_shared/scripts/pfstep/knownred.py, workflows/_shared/scripts/pfstep/landings.py, workflows/_shared/scripts/pfstep/gitmerge/*

package test

// w404_integrate_e2e_test.go: the integration lane end to end through the
// real aihub and the real daemon, the lane's agent steps played by fakepi —
// each step's scripted agent runs the skill's pre-written command lines
// verbatim (`integrate.py collect`, `land.py`, `gate.py --capsule --pins` /
// `--triage`, `integrate.py handoff`, `integrate.py close`), each from the
// capsule's lane snapshot under the daemon's PF_PYTHON, writes the files
// the skill names, registers the hub writes with the skill's `pf step hub
// batch` / `wrap-attrs` lines and hands off as the skill routes (w404Step,
// a python glue; fakepi's `pf step handoff`); the real full gate (gate.py:
// the tree's own scope engine planning `sh tests/check.sh`, every command
// through a fake docker that runs it here) and the lane's fake gh. Landings
// reach origin's main three ways — a develop work item's PR merge (its wrap
// carrying the landing record), a session's merge naming its work item in
// a trailing `(#N TAG)` group (the repo's .polyforge/landings.conf), and a
// person's direct commit naming no work item. No step asks anyone.
//
//   - batch 1: two develop landings and a person's direct commit since the
//     green tag — three landings; the gate is green and tags main; the
//     record names the range and the landings; the repair pair never runs;
//   - batch 2: an innocent develop landing, a session's merge and a
//     develop landing that breaks TestBroken — the triage blames the
//     breaking landing; handoff files one urgent fix ticket on the develop
//     lane for it, claimed for the culprit's reporter, carrying the red as
//     its known_red; the batch closes red, starting where batch 1 ended;
//   - batch 3: one more landing, TestBroken still red — the active known
//     red is left out: no new red, no new ticket, the batch is red with
//     new_red false;
//   - batch 4: the fix ticket lands (a direct commit naming it) — the gate
//     is green and the known red settles fixed on the fix ticket;
//   - batch 5: a landing stales an old test — the batch repairs it in
//     place (a charged rewind to repair, its review, land merges the repair
//     PR onto main under the merge lock), the gate re-runs green on the
//     fix's merge and tags main, zero fix tickets.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestW404IntegrateLaneEndToEnd$' -count=1 -v -timeout 25m

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/conformance/go/oracle/stepcall"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w404Docker is the gate's fake container engine (the release tests'
// shape): the image built from stdin, a container whose --workdir execs
// run here with the image's PATH only.
const w404Docker = `#!/bin/sh
case "$1" in
  version) echo 29.0 ;;
  image) case "$2" in
      ls) [ -e "$CALLLOG.gateimage" ] && echo sha256:gate ;;
      inspect) echo '["PATH=/usr/bin:/bin"]' ;;
    esac ;;
  run) echo "docker run $*" >> "$CALLLOG"; echo gatecid ;;
  rm) echo "docker rm $*" >> "$CALLLOG" ;;
  exec) shift; wd=""; envf=$(mktemp)
    while [ $# -gt 0 ]; do case "$1" in
      --workdir) wd=$2; shift 2 ;;
      --env) printf '%s\n' "$2" >> "$envf"; shift 2 ;;
      *) break ;;
    esac; done
    shift
    if [ -z "$wd" ]; then
      rm -f "$envf"
      case "$*" in *pf-probe:*) exec "$@" ;; esac
      exit 0
    fi
    echo "docker exec $*" >> "$CALLLOG"
    mkdir -p "$CALLLOG.gatetmp" "$CALLLOG.gatehome"
    while IFS= read -r kv; do
      case "$kv" in TMPDIR=*) kv="TMPDIR=$CALLLOG.gatetmp/t" ;; esac
      set -- "$kv" "$@"
    done < "$envf"
    rm -f "$envf"
    cd "$wd" || exit 125
    exec env -i PATH=/usr/bin:/bin HOME="$CALLLOG.gatehome" "$@" ;;
  build)
    for last; do :; done
    if [ "$last" = - ]; then cat > "$CALLLOG.gatedockerfile"; : > "$CALLLOG.gateimage"; exit 0; fi ;;
esac
exit 0
`

// w404Check is the gate's one command: green unless the tree carries a
// file named broken, or a stale-probe names a stale expectation (a
// Go-test-shaped output either way, so the failing unit is located and
// its file found). The probe lets one world carry both reds: a breaking
// landing (I2) and a legitimate product change an old test no longer
// matches (I7, I8) — the batch's repair fixes the expectation, a test
// file, in place.
const w404Check = `#!/bin/sh
if [ -e broken ]; then
  echo "--- FAIL: TestBroken (0.00s)"
  echo "    broken_test.go:3: the tree carries broken"
  echo "FAIL"
  echo "FAIL	example.com/demo/pkg	0.01s"
  exit 1
fi
if [ -e stale-probe ] && [ "$(cat code.txt)" != "$(cat tests/expected.txt)" ]; then
  echo "--- FAIL: TestStale (0.00s)"
  echo "    expected_test.go:1: code.txt is $(cat code.txt), the test expects $(cat tests/expected.txt)"
  echo "FAIL"
  echo "FAIL	example.com/demo/pkg	0.01s"
  exit 1
fi
echo "--- PASS: TestBroken (0.00s)"
echo "--- PASS: TestStale (0.00s)"
echo "PASS"
echo "ok  	example.com/demo/pkg	0.01s"
`

// w404Step is the scripted integrate agent's glue (python3, on the fake
// bin dir as `w404-step`): for one step it runs the skill's pre-written
// command lines exactly as the skill writes them (reusing this round's
// result when it exists, as the skill says), writes the files the skill
// names and registers the hub writes with the skill's own lines — the
// mechanical reading a real agent does — then leaves the hand-off's summary
// (and, on the repair route, the fail) in files fakepi's `pf step handoff`
// reads. `full-gate --repair` takes the repair route when every new red is
// attributed (the stale expectation, a test file).
const w404Step = `#!/usr/bin/env python3
import json, os, subprocess, sys

ART = "artifacts/integrate"
WI = os.environ.get("PF_WI_ID", "")
ROUND = os.environ.get("PF_ROUND", "")

def load(name):
    p = os.path.join(ART, name)
    if not os.path.exists(p):
        return None
    with open(p) as f:
        return json.load(f)

def write(name, obj):
    with open(os.path.join(ART, name), "w") as f:
        json.dump(obj, f)

def run(line):
    return subprocess.run(line, shell=True, cwd=os.getcwd()).returncode

def must(line):
    rc = run(line)
    if rc != 0:
        raise SystemExit("%s: exit %d" % (line, rc))

def fresh(name):
    r = load(name)
    return r is not None and r.get("round") == ROUND

def round_no():
    return int(ROUND) if ROUND.isdigit() else ROUND

def collect(args):
    if not fresh("batch.json"):
        run('"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" collect --json --out artifacts/integrate/batch.json')
    b = load("batch.json")
    if b["exit_code"] != 0:
        raise SystemExit("collect exit %d: %s" % (b["exit_code"], b["summary"]))
    write("collect-output.json", {"summary": b["summary"]})

def land(args):
    brief, plan = load("repair.json"), load("repair-plan.json")
    line = '"$PF_PYTHON" "$PF_SHARED_DIR/scripts/land.py" --batch artifacts/integrate/batch.json'
    if brief and plan and plan.get("brief_round") == brief.get("round"):
        line += " --repair artifacts/integrate/repair-plan.json"
    run(line + " --json --out artifacts/integrate/land.json")
    r = load("land.json")
    if r["exit_code"] not in (0, 1):
        raise SystemExit("land.py exit %d: %s" % (r["exit_code"], r["summary"]))
    write("land-output.json", {"summary": r["summary"]})

def handoff():
    run('"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" handoff --batch artifacts/integrate/batch.json --land artifacts/integrate/land.json --gate artifacts/integrate/gate.json --triage artifacts/integrate/triage.json --ops-out artifacts/integrate/full-gate-ops.json --decision-out artifacts/integrate/gate-decision.json --json --out artifacts/integrate/handoff.json')
    h = load("handoff.json")
    if h["exit_code"] != 0:
        raise SystemExit("integrate.py handoff exit %d: %s" % (h["exit_code"], h["summary"]))
    must("pf step hub batch @artifacts/integrate/full-gate-ops.json")
    write("full-gate-output.json", {"summary": h["summary"]})

def fullgate(args):
    lj = load("land.json"); heads = lj["heads"]
    if not lj["details"].get("gated"):
        handoff(); return
    g = load("gate.json")
    if not (fresh("gate.json") and g.get("heads") == heads):
        run("\"$PF_PYTHON\" \"$PF_SHARED_DIR/scripts/gate.py\" --isolation container --keep-going --capsule . --pins artifacts/integrate/land.json --mark-green --summary \"integration batch $PF_WI_ID\" --json --out artifacts/integrate/gate.json")
        g = load("gate.json")
    if g["exit_code"] == 0:
        handoff(); return
    if g["exit_code"] != 1:
        raise SystemExit("gate exit %d: %s" % (g["exit_code"], g["summary"]))
    t = load("triage.json")
    if not (fresh("triage.json") and t.get("heads") == heads):
        run("\"$PF_PYTHON\" \"$PF_SHARED_DIR/scripts/gate.py\" --isolation container --triage --keep-going --capsule . --pins artifacts/integrate/land.json --gate artifacts/integrate/gate.json --batch artifacts/integrate/batch.json --mark-green --summary \"integration batch $PF_WI_ID\" --json --out artifacts/integrate/triage.json")
        t = load("triage.json")
    if t["exit_code"] not in (0, 1):
        raise SystemExit("triage exit %d: %s" % (t["exit_code"], t["summary"]))
    new = [u for u in t["details"]["units"] if u["class"] not in ("known_red", "flaky")]
    if "--repair" in args and t["exit_code"] == 1 and new and all(u["class"] == "attributed" for u in new):
        write("repair.json", {"round": round_no(), "heads": heads,
                             "units": [{"repo": u["repo"], "unit": u["unit"], "item": u.get("item", ""), "file": u.get("file", ""),
                                        "log": u.get("log", ""), "excerpt": u.get("excerpt", ""), "rerun": u.get("rerun", "")} for u in new]})
        write("gate-decision.json", {"round": round_no(), "result": "red"})
        write("full-gate-output.json", {"verdict": "fail", "fail_reason": "the batch repairs its red units in place", "summary": t["summary"]})
        return
    handoff()

def close(args):
    if not (fresh("close.json") and load("integration-batch.json") is not None):
        run('"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" close --batch artifacts/integrate/batch.json --land artifacts/integrate/land.json --gate artifacts/integrate/gate.json --triage artifacts/integrate/triage.json --handoff artifacts/integrate/handoff.json --decision artifacts/integrate/gate-decision.json --calls runtime-state/step-calls.jsonl --record-out artifacts/integrate/integration-batch.json --json --out artifacts/integrate/close.json')
    c = load("close.json")
    if c["exit_code"] != 0:
        raise SystemExit("integrate.py close exit %d: %s" % (c["exit_code"], c["summary"]))
    must("pf step hub wrap-attrs integration_batch @artifacts/integrate/integration-batch.json")
    write("close-output.json", {"summary": c["summary"]})

def repair(args):
    # the batch's own repair round: no brief, nothing of ours; a plan
    # answering this very brief continues its branch, else start fresh off
    # the brief's pinned heads and fix the stale expectation in place
    brief = load("repair.json")
    if not brief:
        write("repair-output.json", {"summary": "no repair brief: nothing of the batch's repair is ours"}); return
    repos = {}
    for u in brief["units"]:
        d = os.path.join("repos", u["repo"])
        branch = "integrate/repair-" + WI
        if u["repo"] not in repos:
            run("git -C %s fetch origin" % d)
            run("git -C %s checkout -q -B %s %s" % (d, branch, brief["heads"][u["repo"]]))
        with open(os.path.join(d, "code.txt")) as f:
            body = f.read()
        with open(os.path.join(d, "tests", "expected.txt"), "w") as f:
            f.write(body)
        run("git -C %s add -- tests/expected.txt" % d)
        run("git -C %s commit -q -m \"the batch repairs its stale test in place\"" % d)
        if subprocess.run(u["rerun"], shell=True, cwd=d).returncode != 0:
            raise SystemExit("%s: the fix did not turn the unit green" % u["rerun"])
        e = repos.setdefault(u["repo"], {"name": u["repo"], "branch": branch, "base": brief["heads"][u["repo"]], "head": "", "units": [], "items": []})
        e["units"].append(u["unit"]); e["items"].append(u["item"])
    for e in repos.values():
        e["head"] = subprocess.run("git -C %s rev-parse HEAD" % os.path.join("repos", e["name"]), shell=True, capture_output=True, text=True).stdout.strip()
    write("repair-plan.json", {"brief_round": brief.get("round"), "repos": list(repos.values())})
    write("repair-output.json", {"summary": "the batch's red units fixed on integrate/repair-%s (tests only)" % WI})

def review(args):
    brief, plan = load("repair.json"), load("repair-plan.json")
    if not (plan and brief and plan.get("brief_round") == brief.get("round")):
        write("review-output.json", {"summary": "nothing to judge"}); return
    findings = []
    for e in plan["repos"]:
        d = os.path.join("repos", e["name"])
        for p in subprocess.run("git -C %s diff --name-only %s..%s" % (d, e["base"], e["head"]), shell=True, capture_output=True, text=True).stdout.split():
            if not (p.startswith("tests/") or p.startswith("docs/")):
                findings.append("out of the repair scope: %s" % p)
    if findings:
        write("review-output.json", {"verdict": "fail", "fail_reason": "; ".join(findings)}); return
    write("review-output.json", {"summary": "the repair stays inside tests, every brief unit fixed: pass"})

{"collect": collect, "repair": repair, "review": review, "land": land, "full-gate": fullgate, "close": close}[sys.argv[1]](sys.argv[2:])
`

type w404World struct {
	*deliverWorld
	inst   *v1Install
	origin string
	seed   string
	prs    int
	calls  string
}

func newW404World(t *testing.T) *w404World {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed (the scope engine's --json and the scripted agent's glue need it)")
	}
	dw := newDeliverWorld(t)
	w := &w404World{deliverWorld: dw, calls: filepath.Join(dw.root, "docker.log")}
	w.origin = dw.origin("demo")
	w.seed = filepath.Join(dw.root, "seed-demo")
	gh, err := os.ReadFile(filepath.Join(v1Root(t), "test", "testdata", "integrate", "fake-gh.sh"))
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"gh": string(gh), "docker": w404Docker, "w404-step": w404Step} {
		if err := os.WriteFile(filepath.Join(dw.bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	root := v1Root(t)
	engine, _ := os.ReadFile(filepath.Join(root, "workflows", "_shared", "scripts", "verify-scope"))
	gateID, _ := os.ReadFile(filepath.Join(root, "tools", "gate-id"))
	up := "# upgrade\n"
	// the engine imports its library (pfstep), which ships beside it
	libFiles, _ := filepath.Glob(filepath.Join(root, "workflows", "_shared", "scripts", "pfstep", "*.py"))
	lib := map[string]string{}
	for _, f := range libFiles {
		raw, _ := os.ReadFile(f)
		lib[filepath.Join("workflows/_shared/scripts/pfstep", filepath.Base(f))] = string(raw)
	}
	w.write(map[string]string{
		"workflows/_shared/scripts/verify-scope": string(engine),
		"tools/gate-id":                          string(gateID),
		".polyforge/Dockerfile.verify":           "FROM scratch\n",
		".polyforge/verify-scope.conf":           "stack=none\nfull_command=sh tests/check.sh\nrerun=full-1|sh tests/check.sh {unit}\n",
		".polyforge/integrate.conf":              "append_only=docs/upgrade.md\npin=docs/upgrade.md pin.txt\n",
		".polyforge/landings.conf":               "ref=(?<=[( ])#([0-9]+)(?=(?: #[0-9]+)* [A-Z][A-Z0-9]*-[A-Z0-9]+\\))\n",
		"tests/check.sh":                         w404Check,
		"tests/expected.txt":                     "one\n",
		"pkg/broken_test.go":                     "package pkg\n\nfunc TestBroken(t *testing.T) {}\n",
		"docs/upgrade.md":                        up,
		"pin.txt":                                w404Sha(up) + "\n",
		"code.txt":                               "one\n",
	})
	for k, v := range lib {
		w.write(map[string]string{k: v})
	}
	_ = os.Chmod(filepath.Join(w.seed, "workflows", "_shared", "scripts", "verify-scope"), 0o755)
	gitRun(t, w.seed, "add", "-A")
	gitRun(t, w.seed, "commit", "-q", "-m", "the gate tree")
	gitRun(t, w.seed, "tag", "-a", "-m", "{}", "green/20261101-1")
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/main", "refs/tags/green/20261101-1")
	w.inst = newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo", URL: w.origin}})
	w.inst.keepDeliver = true
	return w
}

func w404Sha(s string) string {
	out, err := exec.Command("sh", "-c", "printf %s \"$0\" | sha256sum | cut -c1-64", s).Output()
	if err != nil {
		panic(err)
	}
	return strings.TrimSpace(string(out))
}

func (w *w404World) write(files map[string]string) {
	for rel, s := range files {
		p := filepath.Join(w.seed, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			w.t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			w.t.Fatal(err)
		}
	}
}

// land is one work item as the develop lane leaves it: a develop work
// item, its branch off origin's main (a section appends the upgrade log
// and moves its pin), its PR merged into main (a --no-ff merge, as the
// forge makes it), and its wrap carrying the landed hand-off with the
// merge commit.
func (w *w404World) land(name, section string, files map[string]string) (wi, pr, merge string) {
	t := w.t
	gitRun(t, w.seed, "fetch", "-q", "origin")
	gitRun(t, w.seed, "checkout", "-q", "-B", name, "origin/main")
	if section != "" {
		raw, _ := os.ReadFile(filepath.Join(w.seed, "docs/upgrade.md"))
		up := string(raw) + "\n## " + section + "\n"
		files["docs/upgrade.md"], files["pin.txt"] = up, w404Sha(up)+"\n"
	}
	w.write(files)
	gitRun(t, w.seed, "add", "-A")
	gitRun(t, w.seed, "commit", "-q", "-m", name)
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/"+name)
	head := strings.TrimSpace(gitRun(t, w.seed, "rev-parse", "HEAD"))
	w.prs++
	gitRun(t, w.seed, "checkout", "-q", "-B", "landing", "origin/main")
	gitRun(t, w.seed, "merge", "-q", "--no-ff", "-m", fmt.Sprintf("Merge pull request #%d from %s", w.prs, name), name)
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/main")
	merge = strings.TrimSpace(gitRun(t, w.seed, "rev-parse", "HEAD"))
	d := filepath.Join(w.state, "demo", "prs", fmt.Sprint(w.prs))
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	pr = fmt.Sprintf("https://github.com/fake/demo/pull/%d", w.prs)
	for k, v := range map[string]string{"head": name, "base": "main", "state": "MERGED", "url": pr, "merge": merge} {
		_ = os.WriteFile(filepath.Join(d, k), []byte(v+"\n"), 0o644)
	}
	content := "Landed change " + name + ".\n\n## Acceptance\n\n- AC1 it lands\n"
	raw, err := w.inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: "w404 " + name,
		Content: &content, BundleName: strPtr("develop")})
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	raw = handOver(t, w.inst.client, raw)
	var item struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(raw, &item)
	wi = item.ID
	w.inst.trackWI(wi)
	var b [32]byte
	_, _ = rand.Read(b[:])
	sid := hex.EncodeToString(b[:])
	restore := pf468AnyHost(t, w.inst)
	_, err = w.inst.client.SessionClaim(api.SessionClaimRequest{WorkItemID: wi, SessionID: sid, MachineID: "w404-developer"})
	restore()
	if err != nil {
		t.Fatalf("claim %s: %v", name, err)
	}
	in := map[string]any{"state": "landed",
		"repos":         []any{map[string]any{"repo": "demo", "pr": pr, "head": head, "light_verified_head": head, "merge_commit": merge}},
		"merge_commits": map[string]any{"demo": []any{merge}}}
	if err := w.inst.client.SessionEnd(wi, api.SessionEndRequest{SessionID: sid, Status: api.StatusWrapping}); err != nil {
		t.Fatalf("wrapping %s: %v", name, err)
	}
	if err := w.inst.client.SessionEnd(wi, api.SessionEndRequest{SessionID: sid, Status: api.StatusDone, Attrs: map[string]any{"integration": in}}); err != nil {
		t.Fatalf("wrap %s: %v", name, err)
	}
	return wi, pr, merge
}

// w404BatchGoal is the goal a batch is filed with.
const w404BatchGoal = "integrate: gate the landed work items"

// filer runs pf as the person filing batches does: a cli.toml mapping the
// project (`pf file create` places only a mapped project) and the daemon's
// own socket — no stand-in proxy (v1BusinessEnv interposes one only for a
// command given an aihub URL), so the create reaches aihub through the
// daemon's data-plane proxy, as on a machine; it answers the exit code,
// stdout and stderr. The argv runs exactly as given: unlike v1BusinessCmd
// it appends no --allow-no-acceptance to a submit (the lane
// declares acceptance none, so a batch is submitted as the README files
// it), and a submit carrying the switch is a test defect.
func (w *w404World) filer(t *testing.T, d *v1Daemon, args ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command(w.inst.pfPath, append([]string{"--config", mappingConfigPath(t, d.workspace, []string{v1Project})}, args...)...)
	cmd.Env = v1BusinessEnv(t, append(os.Environ(), "PF_DAEMON_SOCKET="+d.sock))
	if slices.Contains(cmd.Args, "--allow-no-acceptance") {
		t.Fatalf("pf %v: the batch is filed with --allow-no-acceptance, not as the README files it", args)
	}
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return code, stdout.String(), stderr.String()
}

// startBatch files a batch as a person does — `pf file create --bundle
// integrate`, then `pf submit <batch>`, as the lane's README writes them,
// with no --allow-no-acceptance (the batch lists no acceptance) — and
// answers its work item.
func (w *w404World) startBatch(t *testing.T, d *v1Daemon) string {
	t.Helper()
	create := []string{"--json", "file", "create", "--project", v1Project, "--bundle", "integrate", "--goal", w404BatchGoal}
	if slices.Contains(create, "--allow-no-acceptance") {
		t.Fatalf("pf %v: not the README's create", create)
	}
	code, out, errOut := w.filer(t, d, create...)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &wi); code != 0 || err != nil || wi.ID == "" {
		t.Fatalf("pf file create --bundle integrate: exit %d, %v\n%s\n%s", code, err, out, errOut)
	}
	w.inst.trackWI(wi.ID)
	submit := []string{"submit", wi.ID}
	if slices.Contains(submit, "--allow-no-acceptance") {
		t.Fatalf("pf %v: not the README's submit", submit)
	}
	if code, out, errOut := w.filer(t, d, submit...); code != 0 {
		t.Fatalf("pf submit %s: exit %d\n%s\n%s", wi.ID, code, out, errOut)
	}
	return wi.ID
}

// direct commits files straight onto origin's main with msg (a person's
// landing, or a session's when msg names its work item) and answers it.
func (w *w404World) direct(msg string, files map[string]string, remove ...string) string {
	t := w.t
	gitRun(t, w.seed, "fetch", "-q", "origin")
	gitRun(t, w.seed, "checkout", "-q", "-B", "landing", "origin/main")
	w.write(files)
	for _, p := range remove {
		gitRun(t, w.seed, "rm", "-q", "--", p)
	}
	gitRun(t, w.seed, "add", "-A")
	gitRun(t, w.seed, "commit", "-q", "-m", msg)
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/main")
	return strings.TrimSpace(gitRun(t, w.seed, "rev-parse", "HEAD"))
}

// sessionMerge merges a branch carrying files into origin's main the way a
// session lane does: a --no-ff merge whose subject ends in the work
// item's number and the lane's tag.
func (w *w404World) sessionMerge(seq int64, files map[string]string) string {
	t := w.t
	gitRun(t, w.seed, "fetch", "-q", "origin")
	gitRun(t, w.seed, "checkout", "-q", "-B", "lane-x", "origin/main")
	w.write(files)
	gitRun(t, w.seed, "add", "-A")
	gitRun(t, w.seed, "commit", "-q", "-m", "the session's change")
	gitRun(t, w.seed, "checkout", "-q", "-B", "landing", "origin/main")
	gitRun(t, w.seed, "merge", "-q", "--no-ff", "-m", fmt.Sprintf("Merge lane/x (abc): the session's change (#%d R2-X)", seq), "lane-x")
	gitRun(t, w.seed, "push", "-q", "origin", "HEAD:refs/heads/main")
	return strings.TrimSpace(gitRun(t, w.seed, "rev-parse", "HEAD"))
}

// runBatch files a batch, plays plan on it and waits for its wrap.
func (w *w404World) runBatch(t *testing.T, d *v1Daemon, plan []map[string]any) string {
	t.Helper()
	b := w.startBatch(t, d)
	t.Cleanup(func() { killOrphans(b) })
	w.inst.setPlanFull(t, b, plan, nil)
	waitWorkflowStatus(t, d, b, "completed", 600*time.Second)
	w.inst.waitWIStatus(t, b, "done", 60*time.Second)
	return b
}

// w404Action is one step's scripted agent: the glue runs the skill's
// command lines, writes its files and registers its hub writes; fakepi
// then hands off with the summary the glue left (output_file) — done, or
// on the repair route a fail (the glue's fail verdict); extra are the
// scenario's decisions (the glue's flags).
func w404Action(step string, extra ...string) map[string]any {
	return map[string]any{"do": "envelope", "id": step, "outcome": "completed",
		"run":         []string{"w404-step " + step + " " + strings.Join(extra, " ")},
		"output_file": "artifacts/integrate/" + step + "-output.json", "intent_file": "artifacts/integrate/" + step + "-intent.json"}
}

// w404Plan is the plan a batch whose decisions are all mechanical runs
// on (a green, red or empty batch): the fakepi plan indexes its
// envelope actions by spawn number, and on a batch that never rewinds
// over them the two rewind_only steps spawn nothing — their envelopes
// would shift every dispatch after them — so the four spawns the lane
// makes on such a batch take exactly these four envelopes.
func w404Plan() []map[string]any {
	return []map[string]any{w404Action("collect"), w404Action("land"), w404Action("full-gate"), w404Action("close")}
}

// w404PRCount answers the fake gh's PR count of the demo repo (the
// landings and the repair PRs alike).
func w404PRCount(t *testing.T, w *w404World) int {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(w.state, "demo", "prs"))
	if err != nil {
		t.Fatal(err)
	}
	return len(entries)
}

// record answers the batch's integration_batch record from its wrap.
func (w *w404World) record(t *testing.T, batch string) map[string]any {
	t.Helper()
	got, err := w.inst.client.GetWorkItem(batch)
	if err != nil {
		t.Fatal(err)
	}
	rec, _ := got.Attrs["integration_batch"].(map[string]any)
	return rec
}

// w404Ledger answers the batch capsule's call ledger
// (runtime-state/step-calls.jsonl) lines of one kind and step, in order.
func w404Ledger(t *testing.T, capDir, kind, step string) []stepcall.Line {
	t.Helper()
	lines, err := stepcall.Read(capDir)
	if err != nil {
		t.Fatalf("the call ledger: %v", err)
	}
	var out []stepcall.Line
	for _, l := range lines {
		if l.Kind == kind && l.Step == step {
			out = append(out, l)
		}
	}
	return out
}

// w404Made answers the hub writes of one verb a step registered that the
// daemon made (the ledger's exec lines, outcome done), in order.
func w404Made(t *testing.T, capDir, step, verb string) []stepcall.Line {
	t.Helper()
	var out []stepcall.Line
	for _, l := range w404Ledger(t, capDir, stepcall.KindExec, step) {
		if l.Verb == stepcall.VerbHubPrefix+verb && l.Outcome == stepcall.ExecDone {
			out = append(out, l)
		}
	}
	return out
}

// w404Handoffs answers a step's accepted hand-offs on the call ledger, in
// order.
func w404Handoffs(t *testing.T, capDir, step string) []*stepcall.Handoff {
	t.Helper()
	var out []*stepcall.Handoff
	for _, l := range w404Ledger(t, capDir, stepcall.KindResult, step) {
		if l.Verb == stepcall.VerbHandoff && l.Outcome == stepcall.OutcomeOK && l.Handoff != nil {
			out = append(out, l.Handoff)
		}
	}
	return out
}

// w404Result reads one of the batch capsule's artifacts/integrate/ files.
func w404Result(t *testing.T, capDir, name string, v any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "artifacts", "integrate", name))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if err := json.Unmarshal(raw, v); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

func TestW404IntegrateLaneEndToEnd(t *testing.T) {
	w := newW404World(t)
	green := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	w.land("pa", "a", map[string]string{"a.txt": "a\n"})
	w.land("pb", "b", map[string]string{"b.txt": "b\n"})
	hand := w.direct("a person's direct commit", map[string]string{"h.txt": "h\n"})

	sep := string(os.PathListSeparator)
	d := newV1Daemon(t, w.inst, optEnv("PATH="+w.bin+sep+v1BinDir+sep+os.Getenv("PATH"), "FAKE_GH_STATE="+w.state, "FAKE_GH_ORIGINS="+w.root,
		"CALLLOG="+w.calls, "GIT_COMMITTER_NAME=pf-e2e", "GIT_COMMITTER_EMAIL=pf-e2e@invalid", "GIT_AUTHOR_NAME=pf-e2e", "GIT_AUTHOR_EMAIL=pf-e2e@invalid"))
	d.start()

	// --- batch 1: three landings since the green tag, gated green
	b1 := w.runBatch(t, d, w404Plan())
	main1 := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	if main1 != hand {
		t.Fatal("the lane moved main: it merges nothing without a repair")
	}
	if calls, _ := os.ReadFile(filepath.Join(w.state, "calls.log")); strings.Contains(string(calls), "pr merge") {
		t.Fatalf("the lane merged a PR: %s", calls)
	}
	tag := strings.TrimSpace(gitRun(t, w.origin, "tag", "--points-at", main1))
	if !strings.HasPrefix(tag, "green/") {
		t.Fatalf("main's pinned head carries a green tag, got %q", tag)
	}
	if msg := gitRun(t, w.origin, "cat-file", "-p", tag); !strings.Contains(msg, `"runner":"gate.py"`) || !strings.Contains(msg, `"commit":"`+main1+`"`) {
		t.Fatalf("the tag is the full gate's record of main's head:\n%s", msg)
	}
	rec := w.record(t, b1)
	if rec["result"] != "green" || rec["branch"] != "main" || fmt.Sprint(rec["landing_count"]) != "3" ||
		rec["from"].(map[string]any)["demo"] != green || rec["main"].(map[string]any)["demo"] != main1 {
		t.Fatalf("the batch's record names the range and its three landings: %v", rec)
	}
	x := readExecution(t, d.capsuleDir(b1))
	for _, step := range []string{"repair", "review"} {
		if st := x.Steps[step]; st == nil || st.Status != "skipped" || len(st.Attempts) != 0 {
			t.Fatalf("step %s skipped on the first round with no attempt: %+v", step, st)
		}
	}
	fmt.Println("PASS I1 three landings (two develop merges, a person's commit) gated green from the green tag, the record names the range")

	// --- batch 2: an innocent landing, a session's merge and a breaking
	// landing: the triage blames the breaking one, handoff hands it a fix
	w.land("pk", "", map[string]string{"k.txt": "k\n"})
	content := "A session's work.\n\n## Acceptance\n\n- AC1 it lands\n"
	raw, err := w.inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: "w404 session work", Content: &content})
	if err != nil {
		t.Fatal(err)
	}
	var sess api.WorkItem
	_ = json.Unmarshal(raw, &sess)
	w.inst.trackWI(sess.ID)
	w.sessionMerge(sess.Seq, map[string]string{"s.txt": "s\n"})
	culprit, _, breaking := w.land("pr", "", map[string]string{"broken": "x\n", "pkg/broken.go": "package pkg\n"})
	main2 := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	b2 := w.runBatch(t, d, w404Plan())
	capB2 := d.capsuleDir(b2)
	var batch struct {
		Details struct {
			LandingCount int `json:"landing_count"`
			Landings     []struct {
				SHA     string   `json:"sha"`
				Tickets []string `json:"tickets"`
				How     string   `json:"how"`
			} `json:"landings"`
		} `json:"details"`
	}
	w404Result(t, capB2, "batch.json", &batch)
	if batch.Details.LandingCount != 3 || len(batch.Details.Landings) != 3 || batch.Details.Landings[1].How != "message" ||
		fmt.Sprint(batch.Details.Landings[1].Tickets) != "["+sess.Slug+"]" || batch.Details.Landings[2].SHA != breaking {
		t.Fatalf("three landings since batch 1, the session's merge attributed by its message: %+v", batch.Details)
	}
	var triage struct {
		Details struct {
			Units []struct{ Class, Item, Commit, Unit string } `json:"units"`
		} `json:"details"`
	}
	w404Result(t, capB2, "triage.json", &triage)
	culpritWI, err := w.inst.client.GetWorkItem(culprit)
	if err != nil {
		t.Fatal(err)
	}
	if u := triage.Details.Units; len(u) != 1 || u[0].Class != "attributed" || u[0].Item != "items:"+culpritWI.Slug || u[0].Commit != breaking || u[0].Unit != "TestBroken" {
		t.Fatalf("TestBroken blamed on the breaking landing: %+v", u)
	}
	files := w404Made(t, capB2, "full-gate", stepcall.HubFile)
	if len(files) != 1 {
		ops, _ := os.ReadFile(filepath.Join(capB2, "artifacts", "integrate", "full-gate-ops.json"))
		all, _ := os.ReadFile(filepath.Join(capB2, "runtime-state", "step-calls.jsonl"))
		out, _ := os.ReadFile(filepath.Join(capB2, "artifacts", "integrate", "full-gate-output.json"))
		t.Fatalf("one fix ticket filed by full-gate's registered hub write: %+v\nthe ops: %s\nthe output: %s\nthe ledger: %s", files, ops, out, all)
	}
	fixRef := files[0].Ref
	ticket, err := w.inst.client.GetWorkItem(fixRef)
	if err != nil {
		t.Fatal(err)
	}
	kr, _ := ticket.Attrs["known_red"].(map[string]any)
	if ticket.Priority != "urgent" || ticket.BundleName == nil || *ticket.BundleName != "develop" || ticket.Content == nil ||
		!strings.Contains(*ticket.Content, "`sh tests/check.sh TestBroken` exits 0") ||
		fmt.Sprint(ticket.Attrs["claim_for"]) != fmt.Sprint(map[string]any{"user": culpritWI.Reporter, "reason": "fixes:" + culprit}) || kr["state"] != "open" || kr["branch"] != "main" || kr["category"] != "attributed" {
		t.Fatalf("the fix ticket: urgent, develop, claimed for the culprit's reporter, its red as known_red: %+v", ticket)
	}
	var hd struct {
		Details struct {
			Tickets []struct {
				Relations []map[string]string `json:"relations"`
			} `json:"tickets"`
		} `json:"details"`
	}
	w404Result(t, capB2, "handoff.json", &hd)
	if len(hd.Details.Tickets) != 1 || fmt.Sprint(hd.Details.Tickets[0].Relations) != "[map[from:"+culprit+" kind:fixes]]" {
		t.Fatalf("the fix ticket fixes the culprit's work item: %+v", hd.Details)
	}
	rawDeps, err := w.inst.client.DependenciesRaw(fixRef)
	if err != nil {
		t.Fatal(err)
	}
	var deps struct {
		BlockedBy []struct {
			WI   string `json:"wi_id"`
			Kind string `json:"kind"`
		} `json:"blocked_by"`
	}
	if err := json.Unmarshal(rawDeps, &deps); err != nil || len(deps.BlockedBy) != 1 || deps.BlockedBy[0].WI != culprit || deps.BlockedBy[0].Kind != "fixes" {
		t.Fatalf("AIHub holds the edge the file wrote with its create (fixes, from the culprit): %s %v", rawDeps, err)
	}
	if tags := strings.TrimSpace(gitRun(t, w.origin, "tag", "--points-at", main2)); tags != "" {
		t.Fatalf("a red head is never tagged: %q", tags)
	}
	rec = w.record(t, b2)
	if rec["result"] != "red" || rec["from"].(map[string]any)["demo"] != main1 || fmt.Sprint(rec["fix_tickets"]) != "["+fixRef+"]" ||
		!strings.Contains(fmt.Sprint(rec["culprits"]), culpritWI.Slug) {
		t.Fatalf("the red batch's record starts where batch 1 ended and names the culprit and its ticket: %v", rec)
	}
	fmt.Println("PASS I2 three landings (a develop merge, a session's merge, a breaking merge): the culprit found, an urgent fix ticket claimed for its reporter, the red a known red")

	// --- batch 3: TestBroken still red — left out as a known red
	w.land("pc", "", map[string]string{"c.txt": "c\n"})
	b3 := w.runBatch(t, d, w404Plan())
	if rec := w.record(t, b3); rec["result"] != "red" || rec["new_red"] != false || rec["tags"] != nil || !strings.Contains(fmt.Sprint(rec["known_red"]), ticket.Slug) {
		t.Fatalf("only the known red failed: the batch is red with no new red, untagged: %v", rec)
	}
	if files := w404Made(t, d.capsuleDir(b3), "full-gate", stepcall.HubFile); len(files) != 0 {
		t.Fatalf("a known red files no new ticket: %+v", files)
	}
	fmt.Println("PASS I3 the known red left out of the next batch's verdict: no new red, no new ticket")

	// --- batch 4: the fix ticket lands — the known red settles fixed
	w.direct("fix the broken tree ("+ticket.Slug+")", map[string]string{}, "broken")
	b4 := w.runBatch(t, d, w404Plan())
	if rec := w.record(t, b4); rec["result"] != "green" || !strings.Contains(fmt.Sprint(rec["known_red"]), "fixed:["+ticket.Slug+"]") {
		t.Fatalf("the batch is green and settles the known red: %v", rec)
	}
	ticket, _ = w.inst.client.GetWorkItem(fixRef)
	if kr, _ := ticket.Attrs["known_red"].(map[string]any); kr["state"] != "fixed" {
		t.Fatalf("the known red settled fixed on its ticket: %v", ticket.Attrs["known_red"])
	}
	fmt.Println("PASS I4 the fix landed: the batch is green, the known red settled fixed")

	// --- batch 5: a landing stales an old test — the batch repairs it in
	// place; one batch ticket, zero fix tickets, the green tag on main
	w.land("p6", "", map[string]string{"code.txt": "two\n", "stale-probe": "x\n"})
	main5 := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	b5 := w.runBatch(t, d, []map[string]any{
		w404Action("collect"), w404Action("land"), w404Action("full-gate", "--repair"),
		w404Action("repair"), w404Action("review"), w404Action("land"),
		w404Action("full-gate"), w404Action("close"),
	})
	capB5 := d.capsuleDir(b5)
	x = readExecution(t, capB5)
	rws, _ := x.RewindStats["rewinds"].([]any)
	if len(rws) != 1 {
		t.Fatalf("one charged rewind for the repair round: %v", x.RewindStats)
	}
	if rw := rws[0].(map[string]any); rw["gate"] != "full-gate" || rw["to_step"] != "repair" || rw["class"] != "charged" {
		t.Fatalf("the gate's FAIL rewinds to the repair step charged: %v", rw)
	}
	if files := w404Made(t, capB5, "full-gate", stepcall.HubFile); len(files) != 0 {
		t.Fatalf("the in-batch repair files no fix ticket: %+v", files)
	}
	mainNow := strings.TrimSpace(gitRun(t, w.origin, "rev-parse", "main"))
	if mainNow == main5 || strings.TrimSpace(gitRun(t, w.origin, "show", mainNow+":tests/expected.txt")) != "two" {
		t.Fatalf("the repair PR moved main onto the fixed expectation: %s", mainNow)
	}
	if tag := strings.TrimSpace(gitRun(t, w.origin, "tag", "--points-at", mainNow)); !strings.HasPrefix(tag, "green/") {
		t.Fatalf("the re-run gate tags main's head: %q", tag)
	}
	rec = w.record(t, b5)
	recFixes, _ := rec["fixes"].([]any)
	if rec["result"] != "green" || rec["fix_tickets"] != nil || len(recFixes) != 1 || recFixes[0].(map[string]any)["merge"] != mainNow {
		t.Fatalf("the repaired batch's record: %v", rec)
	}
	fmt.Println("PASS I5 the batch repairs a stale test in place: charged rewind, repair PR merged onto main by land, gate re-run green, zero fix tickets")
}
