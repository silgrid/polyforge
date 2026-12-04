package lanedump

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/harness"
	"github.com/silgrid/polyforge/internal/common/workflow"
)

// The pure functions of the workflow package over a corpus: every input
// and Go's answer, replayed by packages/pf-core/test/workflow-funcs.test.ts.

type docVec struct {
	Doc                string                         `json:"doc"`
	Items              []string                       `json:"items"`
	ItemsFound         bool                           `json:"items_found"`
	WholeItems         []string                       `json:"whole_items"`
	Criteria           []workflow.AcceptanceCriterion `json:"criteria"`
	CriteriaFound      bool                           `json:"criteria_found"`
	Section            string                         `json:"section"`
	SectionFound       bool                           `json:"section_found"`
	HasAcceptance      bool                           `json:"has_acceptance"`
	HasAnalysis        bool                           `json:"has_analysis"`
	Unconfirmed        bool                           `json:"unconfirmed"`
	Facts              any                            `json:"facts"`
	Replaced           string                         `json:"replaced"`
	ReplacedFound      bool                           `json:"replaced_found"`
	ItemCount          int                            `json:"item_count"`
	Confirmed          string                         `json:"confirmed"`
	ConfirmedChanged   bool                           `json:"confirmed_changed"`
	Redo               string                         `json:"redo"`
	RedoError          string                         `json:"redo_error"`
	RedoAgain          string                         `json:"redo_again"`
	RedoRequestID      string                         `json:"redo_request_id"`
	RedoRequestIDFound bool                           `json:"redo_request_id_found"`
	EndingLine         string                         `json:"ending_line"`
	EndingLineFound    bool                           `json:"ending_line_found"`
	Front              string                         `json:"front"`
	Body               string                         `json:"body"`
	FrontOK            bool                           `json:"front_ok"`
}

type branchVec struct {
	Template string `json:"template"`
	Seq      int64  `json:"seq"`
	Project  string `json:"project"`
	Target   string `json:"target"`
	Valid    bool   `json:"valid"`
	Name     string `json:"name"`
	NameOK   bool   `json:"name_ok"`
}

type renderVec struct {
	Raw   string            `json:"raw"`
	Vars  map[string]string `json:"vars"`
	Out   string            `json:"out"`
	Error string            `json:"error"`
}

type simpleVec struct {
	In    string `json:"in"`
	Out   string `json:"out"`
	Error string `json:"error"`
	Bool  bool   `json:"bool"`
}

type pathVec struct {
	A     string `json:"a"`
	B     string `json:"b"`
	Clean string `json:"clean"`
	Join  string `json:"join"`
	Dir   string `json:"dir"`
	Base  string `json:"base"`
	IsAbs bool   `json:"is_abs"`
}

type textVec struct {
	In        string `json:"in"`
	Quote     string `json:"quote"`
	TrimSpace string `json:"trim_space"`
}

type funcVectors struct {
	Comment     string      `json:"comment"`
	Docs        []docVec    `json:"docs"`
	Branches    []branchVec `json:"branches"`
	Render      []renderVec `json:"render"`
	Candidates  []simpleVec `json:"candidates"`
	ParamValues []simpleVec `json:"param_values"`
	Headings    []simpleVec `json:"headings"`
	Hint        string      `json:"auto_analysis_marker"`
	Paths       []pathVec   `json:"paths"`
	Texts       []textVec   `json:"texts"`
}

// docCorpus answers the Markdown documents the text functions are run on:
// hand-written shapes and their combinations.
func docCorpus() []string {
	parts := []string{
		"", "\n", "# Title\n", "intro text\n",
		"## Acceptance\n- AC1 first criterion\n- second — carried by build\n",
		"## acceptance criteria\n1. one\n2) two `carried by` review\n   continued line\n\n   after blank\n",
		"## 验收（必填）\n- [ ] 一 carried by `verification`\n- [x] AC07 二\n* AC0 zero\n+ plus item\n",
		"## ACCEPTANCE\n```\n- fenced item\n```\n- real item\n~~~\n- tilde fenced\n~~~\n",
		"## Acceptance\n  - indented two (not top-level)\n - one space ok\n\t- tab item\n- **AC12** bold carried  by  merge-x.\n",
		"## Acceptancex\n- not a heading match\n",
		"## Analysis\nsome analysis\n",
		"## 分析\n\n<!-- pf:auto-analysis task_1 unconfirmed -->\n### 1. 改动范围\nx\n### 3、风险\n4. plain\n   5. indented\n8. out of range\n",
		"## analysiſ\nlong s\n",
		"## analy\u017fis notes\nlong s folds\n",
		"## ANALYSIS notes\n<!--pf:auto-analysis redo_0123456789abcdef unconfirmed-->\n",
		"## 分析\n",
		"## 分析\n   \n",
		"## 历次分析\n\n<!-- pf:analysis-archive redo_1 begin -->\n<details>\n<summary>old</summary>\n\n## 分析\nold text\n</details>\n<!-- pf:analysis-archive redo_1 end -->\n",
		"## Other\n- x\n",
		"# Top\n- item under top\n",
		"---\nname: x\ndescription: y\n---\nbody\n",
		"---  \r\nname: a\n---\t\nbody\n",
		"---\nname: a\n----\nnot closed\n",
		"---\r\na: 1\r\n---\r\nb\r\n",
		"text with ## Acceptance inside\n",
		"## Acceptance\n- AC3 a\n## Analysis\n免分析 2026-11-01\n## Next\n- tail\n",
		"\u00a0## Acceptance\n- nbsp prefixed heading\n",
		"## Acceptance\u0085\n- nel\n",
		"## \u212acceptance\n- kelvin? no\n",
		"## Acceptance\n-\n- \n-  x\n1.y\n10. ten\n",
	}
	var out []string
	out = append(out, parts...)
	for i := 0; i < len(parts); i++ {
		for _, j := range []int{4, 11, 13, 22} {
			if i != j {
				out = append(out, parts[i]+parts[j])
			}
		}
	}
	for _, p := range parts {
		out = append(out, strings.ReplaceAll(p, "\n", "\r\n"), strings.TrimRight(p, "\n"))
	}
	return out
}

func docVecOf(doc string) docVec {
	v := docVec{Doc: doc}
	v.Items, v.ItemsFound = workflow.AcceptanceItems(doc, false)
	v.WholeItems, _ = workflow.AcceptanceItems(doc, true)
	v.Criteria, v.CriteriaFound = workflow.AcceptanceCriteria(doc)
	v.Section, v.SectionFound = workflow.AcceptanceSection(doc)
	v.HasAcceptance = workflow.HasAcceptance(doc)
	v.HasAnalysis = workflow.HasAnalysis(doc)
	v.Unconfirmed = workflow.AnalysisUnconfirmed(doc)
	v.Facts = workflow.ContentFactsOf(doc)
	v.Replaced, v.ReplacedFound = workflow.ReplaceAnalysisSection(doc, "  new body\n### 2. x\n")
	v.ItemCount = workflow.AnalysisItemCount(doc)
	v.Confirmed, v.ConfirmedChanged = workflow.ConfirmAnalysisSection(doc)
	redo, err := workflow.PrepareAnalysisRedo(doc, "redo_0123456789abcdef", "2026-12-04 10:00")
	v.Redo, v.RedoError = redo, errText(err)
	if err == nil {
		again, _ := workflow.PrepareAnalysisRedo(redo, "redo_fedcba9876543210", "2026-12-05 11:00")
		v.RedoAgain = again
	}
	v.RedoRequestID, v.RedoRequestIDFound = workflow.AnalysisRedoRequestID(doc)
	v.EndingLine, v.EndingLineFound = workflow.SectionEndingLine(doc)
	front, body, ok := workflow.SplitFrontmatter([]byte(doc))
	v.Front, v.Body, v.FrontOK = base64.StdEncoding.EncodeToString(front), base64.StdEncoding.EncodeToString(body), ok
	return v
}

func branchCorpus() []branchVec {
	templates := []string{"epic/{seq}", "{project}/epic-{seq}", "e{seq}{seq}", "epic/{seq}.lock", "epic/{nope}", "epic",
		"-x{seq}", "a..{seq}", "a/{seq}/", "a@{{seq}", "a {seq}", "a~{seq}", ".x/{seq}", "x/.y{seq}", "HEAD{seq}", "{seq}.",
		"a//{seq}", "a\\{seq}", "a{seq}\x7f", "ü/{seq}", "{}{seq}", "{{seq}}"}
	var out []branchVec
	for _, tpl := range templates {
		for _, sp := range []struct {
			seq int64
			p   string
		}{{1, "proj"}, {42, "a-b_c"}, {-3, ""}, {9223372036854775807, "x"}} {
			target := workflow.ChildrenBranchTarget(tpl, sp.seq, sp.p)
			out = append(out, branchVec{Template: tpl, Seq: sp.seq, Project: sp.p, Target: target, Valid: workflow.ValidBranchName(target),
				Name: tpl, NameOK: workflow.ValidBranchName(tpl)})
		}
	}
	return out
}

func renderCorpus() []renderVec {
	cases := []renderVec{
		{Raw: "hello {{a}} and {{b}}\n", Vars: map[string]string{"a": "A\n\n", "b": "B"}},
		{Raw: "{{a}}{{a}} {{c}} {{d}} {{c}}", Vars: map[string]string{"a": "x"}},
		{Raw: "no placeholders", Vars: map[string]string{"z": "1", "y": "2"}},
		{Raw: "{{A}} {{1a}} {{a-b}} {{ a }} {{a_b9}}", Vars: map[string]string{"a_b9": "ok"}},
		{Raw: "{{x}}", Vars: map[string]string{"x": "{{y}}"}},
		{Raw: "{{{x}}}", Vars: map[string]string{"x": "v"}},
		{Raw: "", Vars: nil},
	}
	for i := range cases {
		out, err := workflow.RenderStepVars([]byte(cases[i].Raw), cases[i].Vars)
		cases[i].Out, cases[i].Error = string(out), errText(err)
	}
	return cases
}

func candidateCorpus() []simpleVec {
	ins := []string{"pi:example-gateway/model-a", " claude : claude-opus-5-5 : high ", "claude:m:off", "pi:m:off", "pi:m:max:low",
		"pi:m:high:low", "pi:", "pi: :high", "x:m", "nocolon", "", "claude:m:8b", "pi:a:b:c", "pi:m:hgih", "PI:m", "pi:m: xhigh",
		"claude:m:minimal", "pi:m:minimal", "pi::", "claude:\u00e9t\u00e9", "pi:m\t:\tlow", "pi:m:\u00a0low"}
	var out []simpleVec
	for _, in := range ins {
		got, err := harness.Normalize(in)
		out = append(out, simpleVec{In: in, Out: got, Error: errText(err)})
	}
	return out
}

func paramCorpus() []simpleVec {
	ins := []string{"", "x", "a\nb", "a\rb", strings.Repeat("x", 256), strings.Repeat("x", 257), strings.Repeat("é", 128), strings.Repeat("é", 129)}
	var out []simpleVec
	for _, in := range ins {
		out = append(out, simpleVec{In: in, Out: workflow.ParamValueProblem(in)})
	}
	return out
}

func headingCorpus() []simpleVec {
	ins := []string{"## Acceptance", "##Acceptance", "## acceptance-criteria", "## acceptanceX", "  ## 验收 ", "### Acceptance", "##\tAcceptance",
		"## ACCEPTANCE:", "## \u212acceptance", "##\u00a0Acceptance", "## accept", "## 验收标准", "##\u000bAcceptance", "##\fAcceptance"}
	var out []simpleVec
	for _, in := range ins {
		out = append(out, simpleVec{In: in, Bool: workflow.IsAcceptanceHeading(in)})
	}
	return out
}

func pathCorpus() []pathVec {
	ins := []string{"", ".", "..", "/", "//", "a", "a/", "/a/", "a//b", "a/./b", "a/../b", "../a", "../../a/..", "/../a", "a/b/../../..",
		"./a", "a/.", "a/..", "...", "a/.../b", "/a/b/c/", "x/../../y", ".hidden/./x", "a\\b", "é/ü/"}
	var out []pathVec
	for i, a := range ins {
		b := ins[(i*7+3)%len(ins)]
		out = append(out, pathVec{A: a, B: b, Clean: filepath.Clean(a), Join: filepath.Join(a, b), Dir: filepath.Dir(a), Base: filepath.Base(a), IsAbs: filepath.IsAbs(a)})
	}
	return out
}

func textCorpus() []textVec {
	ins := []string{"", "plain", "tab\there", "nl\n", "\x00\x01\x07\x08\x0b\x0c\x1f\x7f", "quote \" back \\", "\u00e9 \u00fc", "\u00a0nbsp\u00a0", "\u0085nel\u0085", "\u2028\u2029", "\ufeffbom\ufeff", "\u3000ideo\u3000", "\u200bzw", "\U0001f600 emoji", "\U000e0001 tag", "\u0378 unassigned", "\ufffd", "  \t\n x \r\n", "\u1680\u2000\u200a\u202f\u205f", "\u00ad soft", "\u061c alm", "\U0001d400 math", "\ue000 private"}
	var out []textVec
	for _, in := range ins {
		out = append(out, textVec{In: in, Quote: strconv.Quote(in), TrimSpace: strings.TrimSpace(in)})
	}
	return out
}

func TestWorkflowFuncVectorsAreCurrent(t *testing.T) {
	if os.Getenv("PF_LANE_DUMP_IN") != "" {
		t.Skip("fuzz mode")
	}
	enterRoot(t)
	v := funcVectors{
		Comment:     "the workflow package's pure functions over a corpus (polyforge#286 dev.29 B1). Written by " + regen + "; replayed by packages/pf-core/test/workflow-funcs.test.ts.",
		Branches:    branchCorpus(),
		Render:      renderCorpus(),
		Candidates:  candidateCorpus(),
		ParamValues: paramCorpus(),
		Headings:    headingCorpus(),
		Hint:        workflow.AutoAnalysisMarker("task_9"),
		Paths:       pathCorpus(),
		Texts:       textCorpus(),
	}
	for _, d := range docCorpus() {
		v.Docs = append(v.Docs, docVecOf(d))
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetIndent("", " ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	got := b.Bytes()
	if os.Getenv("PF_WRITE_LANE_DUMPS") == "1" {
		if err := os.WriteFile(funcsPath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(funcsPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, regen)
	}
	if !bytes.Equal(want, got) {
		t.Fatalf("%s is stale: run %s", funcsPath, regen)
	}
}
