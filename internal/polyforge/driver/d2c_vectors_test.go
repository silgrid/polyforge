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
