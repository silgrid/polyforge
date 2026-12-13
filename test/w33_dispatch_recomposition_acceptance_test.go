// carries: packages/workspace/src/service/ticket-settings.ts, packages/workitem/src/jobs/laneclaim.ts, packages/execution/src/tools/start.ts, test/gate_turns.mjs
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
)

// ---------------------------------------------------------------------------
// Shared fixtures (w33): one daemon identity a restart can bring back,
// an atomic workspace-yaml writer, and the observation faces.

// w33Rig is one workspace + daemon identity: the config, socket and data
// dir pieces a mid-run daemon restart (the SIGKILL chaos shape) needs to
// bring the SAME daemon back.
type w33Rig struct {
	inst *v1Install
	ws   string
	cfg  string
	sock string
	data string
}

// w33RigAt builds the rig over one workspace mapped to project e2e.
func w33RigAt(t *testing.T, inst *v1Install, ws string) *w33Rig {
	t.Helper()
	return &w33Rig{
		inst: inst,
		ws:   ws,
		cfg: w113ConfigFile(t, filepath.Join(t.TempDir(), "cli.toml"),
			inst.url, inst.adminKey, "", []w113WS{{key: ws, projects: []string{"e2e"}}}),
		sock: filepath.Join(shortTmp(t, "w33sock"), "d.sock"),
		data: t.TempDir(),
	}
}

// daemon starts one daemon of the rig (its extra args ride the daemon's
// own flag face — --model-error-grace shortens the supervisor's rule-1
// grace so EWR verdicts land in seconds instead of the 1m default).
func (r *w33Rig) daemon(t *testing.T, extra ...string) *w113Daemon {
	t.Helper()
	opts := []w113DOpt{w113DOptConfig(r.cfg), w113DOptSock(r.sock), w113DOptDataDir(r.data)}
	if len(extra) > 0 {
		opts = append(opts, w113DOptArgs(extra...))
	}
	d := w113NewDaemon(t, r.inst, opts...)
	d.start()
	return d
}

// w33StepYaml builds a workspace yaml pinning one candidate list on every
// step of the vehicle lane (micro). The yaml STEP level outranks the
// bundle's defaults, so the scenarios — not the bundle — govern every
// dispatch's list.
func w33StepYaml(list string) string {
	return "steps:\n  e2e:\n" +
		"    fix: { models: [" + list + "] }\n" +
		"    review: { models: [" + list + "] }\n"
}

// w33Yaml writes the workspace .polyforge.yaml atomically (tmp+rename):
// with composition live at every dispatch, a concurrent read must never
// see a torn half-edited file.
func w33Yaml(t *testing.T, ws, body string) {
	t.Helper()
	p := filepath.Join(ws, ".polyforge.yaml")
	tmp := p + ".w33tmp"
	if err := os.WriteFile(tmp, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, p); err != nil {
		t.Fatal(err)
	}
}

// w33Event is one daemon event of a work item: its kind and decoded body.
type w33Event struct {
	kind string
	body map[string]any
}

// w33Events reads one work item's events (the daemon's events file), in
// order — the observation face for candidate_switched and friends.
func w33Events(t *testing.T, dataDir, wi string) []w33Event {
	t.Helper()
	var out []w33Event
	for _, line := range strings.Split(eventsRaw(t, dataDir), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var e protocol.EventEntry
		if json.Unmarshal([]byte(line), &e) != nil || e.WI != wi {
			continue
		}
		var body map[string]any
		_ = json.Unmarshal(e.Body, &body)
		out = append(out, w33Event{kind: e.Kind, body: body})
	}
	return out
}

// w33EventsOf filters a work item's events by kind.
func w33EventsOf(t *testing.T, dataDir, wi, kind string) []w33Event {
	t.Helper()
	var out []w33Event
	for _, e := range w33Events(t, dataDir, wi) {
		if e.kind == kind {
			out = append(out, e)
		}
	}
	return out
}

// w33WaitEvent polls until one event of the kind lands, answering its
// body.
func w33WaitEvent(t *testing.T, dataDir, wi, kind string, bound time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		if evs := w33EventsOf(t, dataDir, wi, kind); len(evs) > 0 {
			return evs[0].body
		}
		if time.Now().After(deadline) {
			var kinds []string
			for _, e := range w33Events(t, dataDir, wi) {
				kinds = append(kinds, e.kind)
			}
			t.Fatalf("no %s event ever landed for %s within %v (events so far: %v)", kind, wi, bound, kinds)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// w33Models answers the models the fake harness was dispatched under,
// in spawn order (the fakepi journal's per-spawn --model pin) — the
// per-dispatch observation face of the candidate composition.
func w33Models(t *testing.T, capDir string) []string {
	t.Helper()
	var out []string
	for _, e := range w159Spawns(t, capDir, "fakepi.jsonl") {
		m, _ := e["model"].(string)
		out = append(out, m)
	}
	return out
}

// w33WaitModels polls until at least n spawns are journaled, answering
// the models in order.
func w33WaitModels(t *testing.T, capDir string, n int, bound time.Duration) []string {
	t.Helper()
	waitUntil(t, bound, fmt.Sprintf("fewer than %d spawns were ever journaled", n), func() bool {
		return len(w159Spawns(t, capDir, "fakepi.jsonl")) >= n
	})
	return w33Models(t, capDir)
}

// w33WantModels pins the full per-dispatch model sequence.
func w33WantModels(t *testing.T, capDir string, want []string) {
	t.Helper()
	got := w33Models(t, capDir)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("dispatch models %v, want %v", got, want)
	}
}

func waitGateStart(t *testing.T, dir string) {
	t.Helper()
	waitUntil(t, 90*time.Second, "no run opened", func() bool { _, err := os.Stat(filepath.Join(dir, "run.json")); return err == nil })
}

func waitDispatchRun(t *testing.T, dir string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, "run did not settle", func() bool { return gateRun(t, dir).Status != "active" })
	if r := gateRun(t, dir); r.Status != "done" {
		t.Fatalf("run did not complete: %+v", r)
	}
}

func firstDispatch(t *testing.T, dir, want string) {
	t.Helper()
	waitGateStart(t, dir)
	waitUntil(t, 60*time.Second, "no first model RPC", func() bool {
		for _, e := range fakeJournal(t, dir) {
			if e["type"] == "set_model" {
				if got := "pi:" + e["provider"].(string) + "/" + e["modelId"].(string); got != want {
					t.Fatalf("first dispatch %q, want %q", got, want)
				}
				return gateRun(t, dir).Session != ""
			}
		}
		return false
	})
}

// A ledger entry is not proof that the harness got the requested model.
func dispatchSequence(t *testing.T, dir string, models, causes []string) []gateChange {
	t.Helper()
	var starts []gateChange
	var ends []string
	for _, row := range gateLedger(t, dir) {
		c := row.Change
		switch c.Kind {
		case "step.started":
			starts = append(starts, c)
		case "step.ended":
			if len(starts) == 0 || starts[len(starts)-1].Session != c.Session {
				t.Fatalf("unmatched end: %+v", c)
			}
			ends = append(ends, c.Cause)
		}
	}
	var rpc []string
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "set_model" {
			rpc = append(rpc, "pi:"+e["provider"].(string)+"/"+e["modelId"].(string))
		}
	}
	if len(starts) != len(models) || strings.Join(rpc, ",") != strings.Join(models, ",") ||
		len(w159Spawns(t, dir, "fakepi.jsonl")) != len(models) || strings.Join(ends, ",") != strings.Join(causes, ",") {
		t.Fatalf("starts %+v RPC %v causes %v, want %v and %v", starts, rpc, ends, models, causes)
	}
	for i, s := range starts {
		step := "fix"
		if i == len(models)-1 {
			step = "review"
		}
		if s.Step != step || s.Model != models[i] || s.Session == "" {
			t.Fatalf("dispatch %d %+v, want %s on %s", i, s, step, models[i])
		}
	}
	return starts
}

func TestConfigEditGovernsNextDispatch(t *testing.T) {
	inst := newV1Install(t)
	d := gateProject(t, inst)
	a, b, c := fixtureHostChain[0], fixtureHostChain[1], fixtureHostChain[2]
	// Ticket overrides require a registered Pi model, not just a workspace candidate.
	var models []map[string]string
	for _, candidate := range []string{a, b, c} {
		id, ok := strings.CutPrefix(candidate, "pi:fixture-gateway/")
		if !ok {
			t.Fatalf("unexpected fixture candidate %q", candidate)
		}
		models = append(models, map[string]string{"id": id})
	}
	catalog, err := json.Marshal(models)
	if err != nil {
		t.Fatal(err)
	}
	src := t.TempDir()
	w348WriteFile(t, filepath.Join(src, "auth.json"), "{}\n")
	w348WriteFile(t, filepath.Join(src, "models.json"), fmt.Sprintf(`{"providers":{"fixture-gateway":{
		"baseUrl":"http://127.0.0.1:1", "api":"openai-completions", "models":%s
	}}}`, catalog))
	d.extraArgs = append(d.extraArgs, "--operator-agent-dir", src)
	w33Yaml(t, d.workspace, w33StepYaml(a+", "+b))
	wi := inst.newWI(t, "Change the ticket candidates in flight", []map[string]any{
		{"do": "envelope", "id": "fix", "ms": 12000, "crash": "before"}, w222Env("fix"), gatePass(),
	}, nil)
	dir := submitGatePlan(t, d, wi)
	firstDispatch(t, dir, a)
	before := gateRun(t, dir)
	w33Yaml(t, d.workspace, w33StepYaml(c+", "+b))
	for _, step := range []string{"fix", "review"} {
		if got := gateRun(t, dir).Settings.Step[step].Models; strings.Join(got, ",") != a+","+b {
			t.Fatalf("%s did not freeze the project chain: %v", step, got)
		}
		d.pf(t, "override", wi, "--step", step, "--models", c+","+b)
	}
	if r := gateRun(t, dir); before.Session == "" || r.Session != before.Session {
		t.Fatalf("override interrupted %s: %+v", before.Session, r)
	}
	waitDispatchRun(t, dir, 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	starts := dispatchSequence(t, dir, []string{a, c, c}, []string{"exit_other"})
	if starts[1].Session == before.Session {
		t.Error("candidate change resumed old session")
	}
	var crashed bool
	for _, e := range fakeJournal(t, dir) {
		if e["type"] == "crash_before" && e["spawn_n"] == float64(1) {
			crashed = true
		}
	}
	if !crashed {
		t.Error("the first dispatch did not reach its scripted exit after the edit")
	}
	var edits int
	for _, row := range gateLedger(t, dir) {
		if row.Change.Kind == "run.settings" {
			edits++
		}
	}
	if edits != 2 {
		t.Errorf("got %d settings changes, want both ticket edits", edits)
	}
}

func TestInvalidYamlBlocksAndResumeContinues(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	a := fixtureHostChain[0]
	w33Yaml(t, d.workspace, w33StepYaml(a))
	wi := inst.newWI(t, "Keep the accepted fix across a configuration repair", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 12000}, w222Env("review"),
	}, nil)
	dir := submitGatePlan(t, d, wi)
	firstDispatch(t, dir, a)
	w33Yaml(t, d.workspace, "steps: [broken — a half-finished edit\n")
	// Frozen settings keep the existing run independent of the next claim.
	// Invalid input must still be refused where the project file is read.
	other := inst.newWI(t, "Refuse a fresh claim with malformed settings", []map[string]any{w222Env("fix")}, nil)
	code, msg := v26cPfStderr(t, inst, d.sock, "submit", other)
	if code == 0 || !strings.Contains(msg, "DAEMON-414") || !strings.Contains(msg, ".polyforge.yaml") {
		t.Fatalf("invalid project accepted or missing config diagnostic: exit=%d %s", code, msg)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(dir), other, "run.json")); !os.IsNotExist(err) {
		t.Errorf("invalid settings must not open the next run: %v", err)
	}
	waitUntil(t, 120*time.Second, "no review checkpoint", func() bool {
		r := gateRun(t, dir)
		return r.Step == "fix" && r.Awaiting == "butler" && r.Session == ""
	})
	d.pf(t, "run", "decide", wi, "--next", "review", "--why", "fix handed off", "--expect", "fix@1")
	d.pf(t, "run", "decide", wi, "--park", "--why", "Workspace repair: "+msg, "--expect", "review@2")
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	if r := gateRun(t, dir); r.Status != "needs_owner" || r.Step != "review" {
		t.Fatalf("lost review checkpoint: %+v", r)
	}
	entries := gateLedger(t, dir)
	if decision := entries[len(entries)-1].Change; decision.Action != "park" || !strings.Contains(decision.Why, "DAEMON-414") {
		t.Errorf("missing configuration error in park decision: %+v", decision)
	}
	if status := inst.wiStatus(t, other); status != "ready" {
		t.Errorf("malformed settings allowed claim: %s", status)
	}
	w33Yaml(t, d.workspace, w33StepYaml(a))
	d.pf(t, "answer", wi, "--text", "continue")
	waitDispatchRun(t, dir, 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	dispatchSequence(t, dir, []string{a, a}, nil)
	checkGateRun(t, dir, "done", 0, "fix:done", "review:done")
}

func TestManualModelsFrozenWithModelRotation(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst, optSupervision(supBounds{modelErrorGrace: 2 * time.Second}))
	w33Yaml(t, d.workspace, w33StepYaml("pi:fixture-gateway/project-first"))
	a, b := fixtureHostChain[0], fixtureHostChain[1]
	wi := inst.newWI(t, "Rotate within manual candidates only", []map[string]any{
		{"do": "envelope", "id": "fix", "end_turn": true},
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
		w222Env("fix"), w222Env("review"),
	}, nil)
	dir := submitGatePlan(t, d, wi, "--models", a+","+b)
	waitGateStart(t, dir)
	w33Yaml(t, d.workspace, w33StepYaml("pi:fixture-gateway/project-last"))
	waitDispatchRun(t, dir, 150*time.Second)
	starts := dispatchSequence(t, dir, []string{a, a, b, a}, []string{"ended_without_result", "exit_model_class"})
	if starts[0].Session != starts[1].Session || starts[1].Session == starts[2].Session {
		t.Fatalf("want resume then new candidate: %+v", starts)
	}
}

// TestNoDocKeepsClaimTimeFreeze: GIVEN the doc surfaces that assert
// the claim-time candidate freeze, WHEN this change ships, THEN none of
// them keeps the "an edit governs the next claim only" claim and the
// .polyforge.yaml semantics are documented at dispatch time. (The
// recover.go / compose.go comment updates ride the code units that
// delete the paths they describe — a doc test does not read source
// comments.)
func TestNoDocKeepsClaimTimeFreeze(t *testing.T) {
	root := v1Root(t)
	for _, tc := range []struct {
		path    string
		needles []string
	}{
		{"docs/reference/config.md", []string{"next claim"}},
		{"skills/polyforge/SKILL.md", []string{"next claim"}},
		{"docs/design/polyforge-vnext/reference.md", []string{"next claim", "Composed once per claim"}},
	} {
		raw, err := os.ReadFile(filepath.Join(root, tc.path))
		if err != nil {
			t.Fatalf("read %s: %v", tc.path, err)
		}
		for _, needle := range tc.needles {
			if strings.Contains(string(raw), needle) {
				t.Errorf("%s still asserts the claim-time candidate freeze (%q)", tc.path, needle)
			}
		}
	}
	// The replacement semantics are stated: the yaml is read at every
	// dispatch, not once per claim.
	for _, path := range []string{"docs/reference/config.md", "skills/polyforge/SKILL.md"} {
		raw, err := os.ReadFile(filepath.Join(root, path))
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		if !strings.Contains(string(raw), "every dispatch") {
			t.Errorf("%s does not state the dispatch-time recomposition (\"every dispatch\")", path)
		}
	}
}
