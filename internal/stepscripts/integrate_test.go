package stepscripts

// integrate_test.go: `integrate.py collect`, `handoff` and `close` (run
// as a step runs them) with land.py and gate.py on a batch capsule fixture
// — one task repo cloned from a bare origin whose main carries the gate
// tree (the real scope engine, the conf, the Dockerfile, the fixture gate
// script) with its base tagged green, landings merged --no-ff into main or
// committed onto it — and the hub's work items written to a pool file. No
// real remote, container or aihub is touched.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// batchCheck is the fixture's gate: TestBroken is red while the tree
// carries `broken`; TestFlaky is red on its first run while the tree
// carries `flaky` (a marker beside the clone remembers the run).
const batchCheck = `#!/bin/sh
unit=${1:-}
red=0
if [ -z "$unit" ] || [ "$unit" = TestBroken ]; then
  if [ -e broken ]; then
    echo "--- FAIL: TestBroken (0.00s)"; echo "    broken_test.go:3: the tree carries broken"; red=1
  else
    echo "--- PASS: TestBroken (0.00s)"
  fi
fi
if [ -z "$unit" ] || [ "$unit" = TestFlaky ]; then
  if [ -e flaky ] && [ ! -e ../.flaky-seen ]; then
    : > ../.flaky-seen
    echo "--- FAIL: TestFlaky (0.00s)"; echo "    flaky_test.go:3: red on the first run"; red=1
  else
    echo "--- PASS: TestFlaky (0.00s)"
  fi
fi
if [ "$red" = 1 ]; then
  echo "FAIL"; echo "FAIL	example.invalid/demo/pkg	0.01s"; exit 1
fi
echo "PASS"; echo "ok  	example.invalid/demo/pkg	0.01s"
`

// batchFixture is an integration batch's capsule with one task repo `app`.
type batchFixture struct {
	t      *testing.T
	dir    string // the capsule root
	origin string // the bare origin
	seed   string // the clone that lands items on origin's main
	items  []map[string]any
}

func (f *batchFixture) repo() string { return filepath.Join(f.dir, "repos", "app") }

// newBatchFixture builds the fixture: the base commit (tagged
// green/20261101-1) on origin's main, cloned into the capsule.
func newBatchFixture(t *testing.T) *batchFixture {
	t.Helper()
	for _, bin := range []string{"git", "python3", "bash"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s not installed", bin)
		}
	}
	root := t.TempDir()
	f := &batchFixture{t: t, dir: filepath.Join(root, "capsule"), origin: filepath.Join(root, "app.git"), seed: filepath.Join(root, "seed")}
	gitT(t, root, "init", "-q", "--bare", "-b", "main", f.origin)
	gitT(t, root, "clone", "-q", f.origin, f.seed)
	gitT(t, f.seed, "checkout", "-q", "-B", "main")
	engine, err := os.ReadFile(filepath.Join("..", "..", "workflows", "_shared", "scripts", "verify-scope"))
	if err != nil {
		t.Fatal(err)
	}
	gateID, err := os.ReadFile(filepath.Join("..", "..", "tools", "gate-id"))
	if err != nil {
		t.Fatal(err)
	}
	for rel, body := range map[string]string{
		"workflows/_shared/scripts/verify-scope": string(engine),
		"tools/gate-id":                          string(gateID),
		".polyforge/verify-scope.conf":           "stack=none\nfull_command=sh tests/check.sh\nrerun=full-1|sh tests/check.sh {unit}\n",
		".polyforge/Dockerfile.verify":           testDockerfile,
		"tests/check.sh":                         batchCheck,
		"pkg/broken_test.go":                     "package pkg\n\nfunc TestBroken(t *testing.T) {}\n",
		"pkg/flaky_test.go":                      "package pkg\n\nfunc TestFlaky(t *testing.T) {}\n",
		"README":                                 "app\n",
	} {
		writeFile(t, f.seed, rel, body)
	}
	// the engine imports its library (pfstep), which ships beside it
	libFiles, err := filepath.Glob(filepath.Join("..", "..", "workflows", "_shared", "scripts", "pfstep", "*.py"))
	if err != nil || len(libFiles) == 0 {
		t.Fatalf("the engine's library (workflows/_shared/scripts/pfstep): %v %v", libFiles, err)
	}
	for _, lib := range libFiles {
		libRaw, err := os.ReadFile(lib)
		if err != nil {
			t.Fatal(err)
		}
		writeFile(t, f.seed, filepath.Join("workflows", "_shared", "scripts", "pfstep", filepath.Base(lib)), string(libRaw))
	}
	if err := os.Chmod(filepath.Join(f.seed, "workflows", "_shared", "scripts", "verify-scope"), 0o755); err != nil {
		t.Fatal(err)
	}
	commitAll(t, f.seed, "base")
	gitT(t, f.seed, "tag", "-a", "-m", "{}", "green/20261101-1")
	gitT(t, f.seed, "push", "-q", "origin", "main", "refs/tags/green/20261101-1")
	gitT(t, root, "clone", "-q", f.origin, f.repo())
	return f
}

// land merges a branch carrying files into origin's main (--no-ff) as the
// item's landing and records the item (wrapped, its landing record naming
// the merge, reported by usr_<id>); it answers the merge.
func (f *batchFixture) land(id, slug string, files map[string]string) string {
	t := f.t
	t.Helper()
	gitT(t, f.seed, "checkout", "-q", "-b", "feat-"+id)
	for rel, body := range files {
		writeFile(t, f.seed, rel, body)
	}
	commitAll(t, f.seed, id)
	gitT(t, f.seed, "checkout", "-q", "main")
	gitT(t, f.seed, "merge", "-q", "--no-ff", "-m", "Merge "+id, "feat-"+id)
	merge := gitT(t, f.seed, "rev-parse", "HEAD")
	gitT(t, f.seed, "push", "-q", "origin", "main")
	f.items = append(f.items, map[string]any{"id": id, "slug": slug, "status": "done", "reporter": "usr_" + id,
		"attrs": map[string]any{"integration": map[string]any{
			"state":         "landed",
			"repos":         []any{map[string]any{"repo": "app", "pr": "https://forge.invalid/pr/" + id, "merge_commit": merge}},
			"merge_commits": map[string]any{"app": []any{map[string]any{"sha": merge, "merge": true}}},
		}}})
	return merge
}

// originHead answers origin's main head.
func (f *batchFixture) originHead() string { return gitT(f.t, f.seed, "rev-parse", "origin/main") }

// pool writes the work items the hub reads are answered from — the landed
// items, this batch (running on the lane) and extra — and answers its path.
func (f *batchFixture) pool(extra ...map[string]any) string {
	t := f.t
	t.Helper()
	writeFile(t, f.dir, "capsule.json", `{"work_item_id":"wi_batch","project":"p","bundle_name":"integrate"}`)
	all := append([]map[string]any{{"id": "wi_batch", "slug": "p#100", "seq": 100, "status": "running", "bundle_name": "integrate", "attrs": map[string]any{}}}, f.items...)
	all = append(all, extra...)
	raw, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, f.dir, "artifacts/integrate/pool.json", string(raw))
	return filepath.Join(f.dir, "artifacts", "integrate", "pool.json")
}

func (f *batchFixture) art(rel string) string {
	return filepath.Join(f.dir, "artifacts", "integrate", rel)
}

// batchEnv is the integrate lane's step environment.
func batchEnv() []string { return stepEnv("PF_WI_ID=wi_batch", "PF_ROUND=r1") }

// collect runs `integrate.py collect` and answers the exit code and the
// result.
func (f *batchFixture) collect(pool string) (int, *Result, string) {
	f.t.Helper()
	exit, _, errb := invoke(f.t, NameIntegrate, []string{"collect", "--pool", pool, "--capsule", f.dir, "--json", "--out", f.art("batch.json")}, batchEnv(), newFakeRuntime(f.t))
	if _, err := os.Stat(f.art("batch.json")); err != nil {
		return exit, nil, errb
	}
	return exit, readResult(f.t, f.art("batch.json")), errb
}

// land runs land.py with no repair plan: the gate's pins, copied.
func (f *batchFixture) landPins() {
	f.t.Helper()
	exit, _, errb := invokePy(f.t, scriptLand, []string{"--capsule", f.dir, "--batch", f.art("batch.json"), "--json", "--out", f.art("land.json")}, batchEnv())
	if exit != 0 {
		f.t.Fatalf("land.py: exit %d\n%s", exit, errb)
	}
}

// handoff runs `integrate.py handoff` over the fixture's files.
func (f *batchFixture) handoff() (int, *Result, string) {
	f.t.Helper()
	args := []string{"handoff", "--capsule", f.dir, "--batch", f.art("batch.json"), "--land", f.art("land.json"), "--gate", f.art("gate.json"),
		"--triage", f.art("triage.json"), "--ops-out", f.art("full-gate-ops.json"), "--decision-out", f.art("gate-decision.json"),
		"--json", "--out", f.art("handoff.json")}
	exit, _, errb := invoke(f.t, NameIntegrate, args, batchEnv(), newFakeRuntime(f.t))
	if _, err := os.Stat(f.art("handoff.json")); err != nil {
		return exit, nil, errb
	}
	return exit, readResult(f.t, f.art("handoff.json")), errb
}

// close runs `integrate.py close` over the fixture's files.
func (f *batchFixture) close() (int, *Result, string) {
	f.t.Helper()
	args := []string{"close", "--capsule", f.dir, "--batch", f.art("batch.json"), "--land", f.art("land.json"), "--gate", f.art("gate.json"),
		"--triage", f.art("triage.json"), "--handoff", f.art("handoff.json"), "--decision", f.art("gate-decision.json"),
		"--record-out", f.art("integration-batch.json"), "--json", "--out", f.art("close.json")}
	exit, _, errb := invoke(f.t, NameIntegrate, args, batchEnv(), newFakeRuntime(f.t))
	if _, err := os.Stat(f.art("close.json")); err != nil {
		return exit, nil, errb
	}
	return exit, readResult(f.t, f.art("close.json")), errb
}

// readOpsFile reads a hub write array.
func readOpsFile(t *testing.T, path string) []map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var ops []map[string]any
	if err := json.Unmarshal(raw, &ops); err != nil {
		t.Fatalf("%s: %v\n%s", path, err, raw)
	}
	return ops
}

// TestIntegrateCollectTakesTheLandingsSinceTheStart: no batch covered the
// branch yet, so the range starts at its newest green tag; every
// first-parent commit after it is a landing — two lane merges (their
// landing records name the work items) and a person's direct commit (no
// work item: unticketed, its author kept).
func TestIntegrateCollectTakesTheLandingsSinceTheStart(t *testing.T) {
	f := newBatchFixture(t)
	green := f.originHead()
	mA := f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	mB := f.land("wi_b", "p#2", map[string]string{"pkg/b.go": "package pkg\n"})
	writeFile(t, f.seed, "pkg/c.go", "package pkg\n")
	hand := commitAll(t, f.seed, "a person's direct commit")
	gitT(t, f.seed, "push", "-q", "origin", "main")
	exit, res, errb := f.collect(f.pool())
	if exit != 0 || res == nil || res.Verdict != VerdictPass || res.Round != "r1" {
		t.Fatalf("exit %d result %+v\n%s", exit, res, errb)
	}
	var d collectDetails
	detailsOf(t, res, &d)
	if d.Batch != "wi_batch" || d.Branch != "main" || d.Heads["app"] != hand || res.Heads["app"] != hand || d.From["app"] != green || d.Refused != "" || d.Empty != "" {
		t.Fatalf("details: %+v", d)
	}
	if strings.Join(d.Gated, ",") != "app" || d.Repos["app"].Start != "green/20261101-1" || d.LandingCount != 3 {
		t.Fatalf("gated %v repo %+v count %d", d.Gated, d.Repos["app"], d.LandingCount)
	}
	got := []string{}
	for _, ln := range d.Landings {
		got = append(got, ln.SHA[:7]+":"+strings.Join(ln.Tickets, ",")+":"+ln.How)
	}
	want := []string{mA[:7] + ":p#1:record", mB[:7] + ":p#2:record", hand[:7] + "::none"}
	if strings.Join(got, " ") != strings.Join(want, " ") || !d.Landings[2].Unticketed || d.Landings[2].Author.Email == "" {
		t.Fatalf("landings %v (want %v): %+v", got, want, d.Landings)
	}
	if d.Items["p#2"].ID != "wi_b" || d.Items["p#2"].Reporter != "usr_wi_b" {
		t.Fatalf("items: %+v", d.Items)
	}
}

// TestIntegrateCollectStartsWhereTheLastBatchEnded: the newest finished
// batch on the branch ends at the first landing, so this batch takes the
// second alone; a batch on another branch is no start.
func TestIntegrateCollectStartsWhereTheLastBatchEnded(t *testing.T) {
	f := newBatchFixture(t)
	mA := f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	mB := f.land("wi_b", "p#2", map[string]string{"pkg/b.go": "package pkg\n"})
	prev := map[string]any{"id": "wi_prev", "slug": "p#99", "seq": 99, "status": "done", "bundle_name": "integrate",
		"attrs": map[string]any{"integration_batch": map[string]any{"result": "red", "branch": "main", "main": map[string]any{"app": mA}}}}
	epic := map[string]any{"id": "wi_epic", "slug": "p#101", "seq": 101, "status": "done", "bundle_name": "integrate",
		"attrs": map[string]any{"integration_batch": map[string]any{"result": "green", "branch": "epic/7", "main": map[string]any{"app": mB}}}}
	exit, res, errb := f.collect(f.pool(prev, epic))
	if exit != 0 || res == nil {
		t.Fatalf("exit %d\n%s", exit, errb)
	}
	var d collectDetails
	detailsOf(t, res, &d)
	if d.Previous != "p#99" || d.From["app"] != mA || d.LandingCount != 1 || d.Landings[0].SHA != mB {
		t.Fatalf("details: %+v", d)
	}
	// nothing landed since the last batch: empty, nothing gated
	prev["attrs"].(map[string]any)["integration_batch"].(map[string]any)["main"] = map[string]any{"app": mB}
	if _, res, _ = f.collect(f.pool(prev)); res == nil {
		t.Fatal("no result")
	}
	detailsOf(t, res, &d)
	if len(d.Gated) != 0 || !strings.HasPrefix(d.Empty, "nothing new to gate on main") {
		t.Fatalf("empty: %+v", d)
	}
}

// TestIntegrateCollectOneBatchAtATimePerBranch: another unfinished batch on
// the same branch refuses this one (nothing pinned); one on another branch
// does not.
func TestIntegrateCollectOneBatchAtATimePerBranch(t *testing.T) {
	f := newBatchFixture(t)
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	other := func(branch string) map[string]any {
		return map[string]any{"id": "wi_other", "slug": "p#102", "seq": 102, "status": "running", "bundle_name": "integrate",
			"attrs": map[string]any{"integrate": map[string]any{"branch": branch}}}
	}
	_, res, errb := f.collect(f.pool(other("main")))
	if res == nil {
		t.Fatalf("no result\n%s", errb)
	}
	var d collectDetails
	detailsOf(t, res, &d)
	if !strings.Contains(d.Refused, "p#102") || len(d.Heads) != 0 || !strings.HasPrefix(res.Summary, "refused: ") {
		t.Fatalf("refused: %+v %q", d, res.Summary)
	}
	if _, res, _ = f.collect(f.pool(other("epic/3"))); res == nil {
		t.Fatal("no result")
	}
	var d2 collectDetails
	detailsOf(t, res, &d2)
	if d2.Refused != "" || strings.Join(d2.Gated, ",") != "app" {
		t.Fatalf("another branch's batch refuses nothing: %+v", d2)
	}
}

func TestIntegrateRefusesUnusableInvocations(t *testing.T) {
	f := newBatchFixture(t)
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{}, "collect | handoff | close | count"},
		{[]string{"collect", "--pool", "x", "extra"}, "unexpected arguments"},
		{[]string{"collect", "--pool", filepath.Join(f.dir, "none.json"), "--capsule", t.TempDir()}, "the task repos"},
		{[]string{"handoff", "--capsule", f.dir}, "--batch, --ops-out and --decision-out are required"},
		{[]string{"close", "--capsule", f.dir}, "--batch, --decision and --record-out are required"},
		{[]string{"count"}, "--branch, --project"},
		{[]string{"other"}, "no subcommand"},
	} {
		exit, _, errb := invoke(t, NameIntegrate, tc.args, batchEnv(), newFakeRuntime(t))
		if exit != 2 || !strings.Contains(errb, tc.want) {
			t.Errorf("%v: exit %d, stderr %q (want %q)", tc.args, exit, errb, tc.want)
		}
	}
	exit, _, _ := invoke(t, NameIntegrate, []string{"collect", "--pool", filepath.Join(f.dir, "none.json"), "--capsule", f.dir, "--out", f.art("batch.json")}, batchEnv(), newFakeRuntime(t))
	if res := readResult(t, f.art("batch.json")); exit != 2 || res.Verdict != VerdictError || !strings.Contains(res.Summary, "none.json") {
		t.Fatalf("exit %d result %+v", exit, res)
	}
}

// TestIntegrateGreenBatchEndToEnd: collect, land (nothing to land: the
// pins copied), the real gate with --mark-green, handoff and close — the
// record is green with the tag, from the green tag to the head.
func TestIntegrateGreenBatchEndToEnd(t *testing.T) {
	f := newBatchFixture(t)
	green := f.originHead()
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	f.landPins()
	head := f.originHead()
	exit, stdout, errb := invoke(t, NameGate, []string{"--capsule", f.dir, "--pins", f.art("land.json"), "--mark-green", "--summary", "batch wi_batch", "--json", "--out", f.art("gate.json")}, batchEnv(), newFakeRuntime(t))
	if exit != 0 {
		t.Fatalf("gate.py: exit %d\n%s\n%s", exit, stdout, errb)
	}
	var gd gateDetails
	detailsOf(t, readResult(t, f.art("gate.json")), &gd)
	tag := gd.Tags["app"]
	if !strings.HasPrefix(tag, "green/") || gd.Repos["app"].Branch != "main" {
		t.Fatalf("gate: %+v", gd)
	}
	exit, hres, errb := f.handoff()
	if exit != 0 || hres == nil || !strings.Contains(hres.Summary, "the batch is green: 0 fix ticket(s)") {
		t.Fatalf("handoff: exit %d %+v\n%s", exit, hres, errb)
	}
	if ops := readOpsFile(t, f.art("full-gate-ops.json")); len(ops) != 0 {
		t.Fatalf("a green batch with no known red writes nothing: %v", ops)
	}
	exit, res, errb := f.close()
	if exit != 0 || res == nil || res.Verdict != VerdictPass {
		t.Fatalf("close: exit %d %+v\n%s", exit, res, errb)
	}
	var cd closeDetails
	detailsOf(t, res, &cd)
	ib := cd.IntegrationBatch
	if ib["result"] != "green" || ib["branch"] != "main" || fmt.Sprint(ib["from"]) != "map[app:"+green+"]" || fmt.Sprint(ib["main"]) != "map[app:"+head+"]" ||
		fmt.Sprint(ib["tags"]) != "map[app:"+tag+"]" || fmt.Sprint(ib["items"]) != "[p#1]" || ib["landing_count"] != float64(1) {
		t.Fatalf("record: %v", ib)
	}
}

// TestIntegrateRedBatchHandsTheCulpritAFixTicket (the acceptance: three
// landings, one of them red, found): a lane's merge, a person's direct
// commit and the merge that breaks TestBroken land; the triage blames the
// breaking landing; handoff files one urgent fix ticket for it — relation
// fixes to its work item, claim_for its reporter, the red test as its
// known_red — and close records the culprit. A second batch with the red
// still standing leaves it out as a known red: no new red, no new ticket.
func TestIntegrateRedBatchHandsTheCulpritAFixTicket(t *testing.T) {
	f := newBatchFixture(t)
	f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	writeFile(t, f.seed, "pkg/c.go", "package pkg\n")
	commitAll(t, f.seed, "a person's direct commit")
	gitT(t, f.seed, "push", "-q", "origin", "main")
	mB := f.land("wi_b", "p#2", map[string]string{"broken": "x\n"})
	if exit, _, errb := f.collect(f.pool()); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	f.landPins()
	if exit, _, errb := invoke(t, NameGate, []string{"--capsule", f.dir, "--pins", f.art("land.json"), "--json", "--out", f.art("gate.json")}, batchEnv(), newFakeRuntime(t)); exit != 1 {
		t.Fatalf("the gate: exit %d\n%s", exit, errb)
	}
	triage := []string{"--triage", "--capsule", f.dir, "--pins", f.art("land.json"), "--gate", f.art("gate.json"), "--batch", f.art("batch.json"), "--json", "--out", f.art("triage.json")}
	if exit, _, errb := invoke(t, NameGate, triage, batchEnv(), newFakeRuntime(t)); exit != 1 {
		t.Fatalf("the triage: exit %d\n%s", exit, errb)
	}
	var td triageDetails
	detailsOf(t, readResult(t, f.art("triage.json")), &td)
	if len(td.Units) != 1 || td.Units[0].Class != "attributed" || td.Units[0].Item != "items:p#2" || td.Units[0].Commit != mB {
		t.Fatalf("triage: %+v", td.Units)
	}
	exit, hres, errb := f.handoff()
	if exit != 0 || hres == nil {
		t.Fatalf("handoff: exit %d\n%s", exit, errb)
	}
	ops := readOpsFile(t, f.art("full-gate-ops.json"))
	var file map[string]any
	names := map[string]any{}
	for _, op := range ops {
		switch {
		case op["verb"] == "file":
			file = op
		case op["verb"] == "attrs":
			names[op["name"].(string)] = op["value"]
		}
	}
	if file == nil || file["priority"] != "urgent" || file["lane"] != "develop" || fmt.Sprint(file["relations"]) != "[map[from:wi_b kind:fixes]]" ||
		!strings.Contains(file["content"].(string), "`sh tests/check.sh TestBroken` exits 0") {
		t.Fatalf("the fix ticket: %v", file)
	}
	var hd struct {
		Tickets []struct {
			ClaimFor  string              `json:"claim_for"`
			Relations []map[string]string `json:"relations"`
		} `json:"tickets"`
	}
	detailsOf(t, hres, &hd)
	if len(hd.Tickets) != 1 || fmt.Sprint(hd.Tickets[0].Relations) != "[map[from:wi_b kind:fixes]]" || hd.Tickets[0].ClaimFor != "usr_wi_b" {
		t.Fatalf("the fix ticket fixes the culprit's work item, claimed for its reporter: %+v", hd)
	}
	kr, _ := names["known_red"].(map[string]any)
	if fmt.Sprint(names["claim_for"]) != "map[reason:fixes:wi_b user:usr_wi_b]" || kr["state"] != "open" || kr["branch"] != "main" || kr["category"] != "attributed" {
		t.Fatalf("its attrs: %v", names)
	}
	dec, err := os.ReadFile(f.art("gate-decision.json"))
	if err != nil || !strings.Contains(string(dec), `"result": "red"`) {
		t.Fatalf("the decision: %s %v", dec, err)
	}
	exit, res, errb := f.close()
	if exit != 0 || res == nil {
		t.Fatalf("close: exit %d\n%s", exit, errb)
	}
	var cd closeDetails
	detailsOf(t, res, &cd)
	if cd.IntegrationBatch["result"] != "red" || !strings.Contains(fmt.Sprint(cd.IntegrationBatch["culprits"]), "p#2") || cd.IntegrationBatch["tags"] != nil {
		t.Fatalf("record: %v", cd.IntegrationBatch)
	}
	// the next batch: the fix ticket carries the red as an active known red
	ticket := map[string]any{"id": "wi_fix", "slug": "p#103", "seq": 103, "status": "ready", "attrs": map[string]any{"known_red": kr}}
	f.land("wi_d", "p#4", map[string]string{"pkg/d.go": "package pkg\n"})
	prev := map[string]any{"id": "wi_prev", "slug": "p#99", "seq": 99, "status": "done", "bundle_name": "integrate",
		"attrs": map[string]any{"integration_batch": cd.IntegrationBatch}}
	if exit, _, errb := f.collect(f.pool(prev, ticket)); exit != 0 {
		t.Fatalf("collect: %d\n%s", exit, errb)
	}
	f.landPins()
	if exit, _, errb := invoke(t, NameGate, []string{"--capsule", f.dir, "--pins", f.art("land.json"), "--json", "--out", f.art("gate.json")}, batchEnv(), newFakeRuntime(t)); exit != 1 {
		t.Fatalf("the gate: exit %d\n%s", exit, errb)
	}
	if exit, _, errb := invoke(t, NameGate, triage, batchEnv(), newFakeRuntime(t)); exit != 1 {
		t.Fatalf("the triage: exit %d\n%s", exit, errb)
	}
	detailsOf(t, readResult(t, f.art("triage.json")), &td)
	if len(td.Units) != 1 || td.Units[0].Class != "known_red" || td.NewRed {
		t.Fatalf("the known red is left out: %+v", td)
	}
	if exit, hres, errb = f.handoff(); exit != 0 || hres == nil || !strings.Contains(hres.Summary, "the batch is red: 0 fix ticket(s)") {
		t.Fatalf("handoff: exit %d %+v\n%s", exit, hres, errb)
	}
	if ops := readOpsFile(t, f.art("full-gate-ops.json")); len(ops) != 0 {
		t.Fatalf("a known red files nothing new: %v", ops)
	}
}

// writeGate writes a gate.py result for the fixture by hand: app judged at
// head, passed or not, with tag.
func (f *batchFixture) writeGate(head string, passed bool, tag string) {
	res := &Result{Schema: Schema, Command: NameGate, Details: map[string]any{
		"mode": "capsule", "gated": []string{"app"},
		"repos": map[string]any{"app": map[string]any{"head": head, "tag": tag, "result": map[string]any{"commit": head, "passed": passed, "runner": "gate.py", "runner_version": "2"}}},
	}}
	if err := WriteResult(f.art("gate.json"), res); err != nil {
		f.t.Fatal(err)
	}
}
