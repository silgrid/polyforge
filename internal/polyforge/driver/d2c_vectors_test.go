package driver

// d2c_vectors_test.go: the driver's own failure-text classification as
// vectors for the TS port (polyforge#286 dev.29 D2c, plan-test G1). The
// texts are every string literal of the Go tests that judge failure text
// (d2cTextSources), so the TS side is held to every sample those tests
// hold Go to; for each text the vector records what classifyTextWith,
// classifyWaitFailureWith (an exited process's text, an error turn's, and
// the driver's own error), verdictCauseWith, unresolvedModel and
// isHostError answer, without and with an additional rule set.
// packages/pf-engine's test/driver-loop/classify.test.ts replays every
// vector through the TS port.
//
// conformance/tables/d2c-classify.json is written by
// `PF_WRITE_D2C_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2cClassifyVectors`
// and pinned by the same test without the switch.

import (
	"context"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

var d2cVecPath = filepath.Join("..", "..", "..", "conformance", "tables", "d2c-classify.json")

const d2cRegen = "PF_WRITE_D2C_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2cClassifyVectors (from the repository root)"

// d2cTextSources are the test files whose string literals are the samples.
var d2cTextSources = []string{
	"supervision_test.go", "supervision_rules_test.go", "claude_d7_test.go", "claude_live_turn_parity_test.go",
	"d7_ratelimit_test.go", "d8_upstream_transient_test.go", "gateway_transient_test.go", "stderr_incomplete_test.go",
	"stream_ended_repro_test.go", "upstream_4xx_retry_repro_test.go", "upstream_4xx_retry_json_test.go",
	"w51_added_rules_test.go", "live_error_turn_test.go",
}

// d2cRules is the additional rule set the "with rules" half of every vector
// is judged over ((?i) is the only flag; the TS side maps it to "i").
var d2cRules = struct {
	Transient []string `json:"transient"`
	Model     []string `json:"model"`
}{
	Transient: []string{`(?i)gateway hiccup`, `(?i)upstream.{0,20}flaked`},
	Model:     []string{`(?i)model\s+retired`, `(?i)overload`, `(?i)quota`},
}

type d2cWait struct {
	Cause    string `json:"cause"`
	ExitCode int    `json:"exit_code"`
	Detail   string `json:"detail"`
	Source   string `json:"source"`
	ErrText  string `json:"err_text"`
}

type d2cJudged struct {
	TextExited    [2]string `json:"text_exited"`
	TextLive      [2]string `json:"text_live"`
	Exited        d2cWait   `json:"exited"`
	ExitedTurnErr d2cWait   `json:"exited_turn_error"`
	Own           d2cWait   `json:"own"`
	Verdict       [2]string `json:"verdict"`
}

type d2cVector struct {
	Text            string    `json:"text"`
	UnresolvedModel bool      `json:"unresolved_model"`
	HostError       bool      `json:"host_error"`
	Builtin         d2cJudged `json:"builtin"`
	Added           d2cJudged `json:"added"`
}

type d2cFile struct {
	Note    string      `json:"note"`
	Rules   interface{} `json:"rules"`
	Vectors []d2cVector `json:"vectors"`
}

func d2cWaitOf(err error, rules *TextRules) d2cWait {
	c, code, detail, src, et := classifyWaitFailureWith(err, rules)
	return d2cWait{Cause: c, ExitCode: code, Detail: detail, Source: src, ErrText: et}
}

func d2cJudge(text string, rules *TextRules) d2cJudged {
	var j d2cJudged
	j.TextExited[0], j.TextExited[1] = classifyTextWith(text, true, rules)
	j.TextLive[0], j.TextLive[1] = classifyTextWith(text, false, rules)
	j.Exited = d2cWaitOf(&ExitedError{Step: "s", SpawnN: 3, ExitCode: 1, LastError: text}, rules)
	j.ExitedTurnErr = d2cWaitOf(&ExitedError{Step: "s", SpawnN: 3, ExitCode: 1, LastError: text, TurnError: true}, rules)
	j.Own = d2cWaitOf(errors.New(text), rules)
	j.Verdict[0], j.Verdict[1] = verdictCauseWith(supervise.StepDead{Step: "s", SpawnN: 3, Cause: supervise.CauseModelError, TurnError: text}, rules)
	return j
}

// d2cTexts collects the string literals of the source files, sorted and
// deduplicated (blank ones dropped).
func d2cTexts(t *testing.T) []string {
	t.Helper()
	seen := map[string]bool{}
	fset := token.NewFileSet()
	for _, name := range d2cTextSources {
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		ast.Inspect(f, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			s, err := strconv.Unquote(lit.Value)
			if err == nil && len(s) >= 3 {
				seen[s] = true
			}
			return true
		})
	}
	// the edges the samples miss: a CJK clause bound, a cut across runes, an astral rune in a counted gap
	for _, s := range []string{
		"额度已经用尽", "额度，用尽", "账户已被管理员停用", "接口无权限", "权限不足", "并发过高，请稍后", "请求太频繁",
		"model 😀😀 not found", "tool call 😀 incomplete", "Model x not found", "  401 \n", "",
	} {
		seen[s] = true
	}
	out := make([]string, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func TestD2cClassifyVectors(t *testing.T) {
	rules := &TextRules{}
	for _, p := range d2cRules.Transient {
		rules.Transient = append(rules.Transient, regexp.MustCompile(p))
	}
	for _, p := range d2cRules.Model {
		rules.Model = append(rules.Model, regexp.MustCompile(p))
	}
	file := d2cFile{
		Note:  "generated by " + d2cRegen + "; do not edit",
		Rules: d2cRules,
	}
	for _, text := range d2cTexts(t) {
		file.Vectors = append(file.Vectors, d2cVector{
			Text:            text,
			UnresolvedModel: unresolvedModel(text),
			HostError:       isHostError(errors.New(text)),
			Builtin:         d2cJudge(text, nil),
			Added:           d2cJudge(text, rules),
		})
	}
	raw, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	if os.Getenv("PF_WRITE_D2C_VECTORS") == "1" {
		if err := os.WriteFile(d2cVecPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	pinned, err := os.ReadFile(d2cVecPath)
	if err != nil {
		t.Fatalf("read the pinned vectors (regenerate: %s): %v", d2cRegen, err)
	}
	if string(pinned) != string(raw) {
		t.Fatalf("%s is stale: regenerate with %s", d2cVecPath, d2cRegen)
	}
}

// ---------------------------------------------------------------------------
// Run vectors (plan-test G4 for the loop): whole Run passes over a scripted
// spawner and a fixed clock — the dispatch order, Run's error, the event
// kinds and execution.json's bytes afterwards. test/driver-loop/run.test.ts
// replays every scenario through the TS loop.
//
// conformance/tables/d2c-run.json is written by
// `PF_WRITE_D2C_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2cRunVectors`.

var d2cRunPath = filepath.Join("..", "..", "..", "conformance", "tables", "d2c-run.json")

const d2cRunRegen = "PF_WRITE_D2C_VECTORS=1 GOWORK=off go test ./internal/polyforge/driver -run TestD2cRunVectors (from the repository root)"

type d2cRunStep struct {
	ID     string `json:"id"`
	Gate   bool   `json:"gate,omitempty"`
	OnFail string `json:"on_fail,omitempty"`
}

// d2cRunEntry is one scripted dispatch: a hand-off ("done", "fail",
// "blocked") or an exit without one ("exit").
type d2cRunEntry struct {
	Kind      string `json:"kind"`
	ExitCode  int    `json:"exit_code,omitempty"`
	LastError string `json:"last_error,omitempty"`
	TurnError bool   `json:"turn_error,omitempty"`
}

type d2cRunScenario struct {
	Name       string        `json:"name"`
	Steps      []d2cRunStep  `json:"steps"`
	Script     []d2cRunEntry `json:"script"`
	Dispatched []string      `json:"dispatched"`
	RunError   string        `json:"run_error"`
	Events     []string      `json:"events"`
	Execution  string        `json:"execution"`
}

type d2cRunFile struct {
	Note      string           `json:"note"`
	Clock     string           `json:"clock"`
	WI        string           `json:"wi"`
	Scenarios []d2cRunScenario `json:"scenarios"`
}

const d2cRunClock = "2026-09-20T08:00:00Z"

func d2cRunScenarios() []d2cRunScenario {
	done := d2cRunEntry{Kind: "done"}
	return []d2cRunScenario{
		{Name: "one step", Steps: []d2cRunStep{{ID: "s"}}, Script: []d2cRunEntry{done}},
		{Name: "three steps", Steps: []d2cRunStep{{ID: "a"}, {ID: "b"}, {ID: "c"}}, Script: []d2cRunEntry{done, done, done}},
		{Name: "gate fail rewinds then passes", Steps: []d2cRunStep{{ID: "a"}, {ID: "check", Gate: true, OnFail: "a"}},
			Script: []d2cRunEntry{done, {Kind: "fail"}, done, done}},
		{Name: "gate fail without on_fail terminates", Steps: []d2cRunStep{{ID: "a"}, {ID: "check", Gate: true}},
			Script: []d2cRunEntry{done, {Kind: "fail"}}},
		{Name: "incomplete parks blocked", Steps: []d2cRunStep{{ID: "s"}}, Script: []d2cRunEntry{{Kind: "blocked"}}},
		{Name: "other exit resumes once then passes", Steps: []d2cRunStep{{ID: "s"}},
			Script: []d2cRunEntry{{Kind: "exit", ExitCode: 137}, done}},
		{Name: "other exits block at two", Steps: []d2cRunStep{{ID: "s"}},
			Script: []d2cRunEntry{{Kind: "exit", ExitCode: 137}, {Kind: "exit", ExitCode: 101}}},
		{Name: "rate limit backs off and retries", Steps: []d2cRunStep{{ID: "s"}},
			Script: []d2cRunEntry{{Kind: "exit", ExitCode: 1, LastError: "provider returned HTTP 429"}, done}},
		{Name: "model error with no chain blocks", Steps: []d2cRunStep{{ID: "s"}},
			Script: []d2cRunEntry{{Kind: "exit", ExitCode: 1, TurnError: true}}},
	}
}

func d2cRunOne(t *testing.T, sc d2cRunScenario) d2cRunScenario {
	t.Helper()
	dir := t.TempDir()
	execPath := filepath.Join(dir, "runtime-state", "execution.json")
	var steps []StepSpec
	for _, s := range sc.Steps {
		spec := StepSpec{ID: s.ID, Gate: s.Gate}
		if s.OnFail != "" {
			spec.OnFail = &OnFail{Target: s.OnFail}
		}
		steps = append(steps, spec)
	}
	sp := &fakeSpawner{}
	for _, e := range sc.Script {
		switch e.Kind {
		case "done":
			sp.script = append(sp.script, done(""))
		case "fail":
			sp.script = append(sp.script, gateFAIL())
		case "blocked":
			sp.script = append(sp.script, incomplete())
		case "exit":
			sp.script = append(sp.script, fakeEntry{err: &ExitedError{ExitCode: e.ExitCode, LastError: e.LastError, TurnError: e.TurnError}})
		default:
			t.Fatalf("scenario %q: unknown entry kind %q", sc.Name, e.Kind)
		}
	}
	clock, err := time.Parse(time.RFC3339Nano, d2cRunClock)
	if err != nil {
		t.Fatal(err)
	}
	log := &eventLog{}
	d, err := New(Config{
		WI:       WIInfo{ID: "wi_d2c", CapsuleDir: dir, BundleName: "b"},
		ExecPath: execPath,
		Workflow: testLane(4, steps...),
		Spawner:  sp,
		Log:      log,
		Now:      func() time.Time { return clock },
		Sleep:    func(context.Context, time.Duration) {},
	})
	if err != nil {
		t.Fatalf("scenario %q: New: %v", sc.Name, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out := sc
	if rerr := d.Run(ctx); rerr != nil {
		out.RunError = rerr.Error()
	}
	out.Dispatched = sp.dispatched()
	out.Events = log.kinds()
	raw, err := os.ReadFile(execPath)
	if err != nil {
		t.Fatalf("scenario %q: %v", sc.Name, err)
	}
	out.Execution = string(raw)
	return out
}

func TestD2cRunVectors(t *testing.T) {
	file := d2cRunFile{Note: "generated by " + d2cRunRegen + "; do not edit", Clock: d2cRunClock, WI: "wi_d2c"}
	for _, sc := range d2cRunScenarios() {
		file.Scenarios = append(file.Scenarios, d2cRunOne(t, sc))
	}
	raw, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	if os.Getenv("PF_WRITE_D2C_VECTORS") == "1" {
		if err := os.WriteFile(d2cRunPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	pinned, err := os.ReadFile(d2cRunPath)
	if err != nil {
		t.Fatalf("read the pinned vectors (regenerate: %s): %v", d2cRunRegen, err)
	}
	if string(pinned) != string(raw) {
		t.Fatalf("%s is stale: regenerate with %s", d2cRunPath, d2cRunRegen)
	}
}
