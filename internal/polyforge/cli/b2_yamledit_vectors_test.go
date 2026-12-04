package cli

// b2_yamledit_vectors_test.go: the Go side of the TS port of the
// byte-preserving `.polyforge.yaml` step editor (polyforge#286 dev.29 B2,
// packages/pf-core/src/config/yamledit.ts). It runs a fixed table of
// inputs through the unexported editor half of config_yaml_edit.go —
// editStepsYAML, stepLeafValue, parseModelList, parseStepKey,
// isWorkspaceKey — and pins what Go answers in
// conformance/tables/b2-yamledit-vectors.json, which
// packages/pf-core/test/config-yamledit.test.ts replays byte for byte.
//
// The package embeds webui/dist: on a checkout without a frontend build,
// run the regenerate command with `-overlay` mapping webui/embed.go to a
// stub that serves an in-memory tree.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// b2YAMLEditVecPath is the pinned vector file (the test runs in internal/polyforge/cli).
var b2YAMLEditVecPath = filepath.Join("..", "..", "..", "conformance", "tables", "b2-yamledit-vectors.json")

const b2YAMLEditRegen = "PF_WRITE_B2_YAMLEDIT_VECTORS=1 GOWORK=off go test -count=1 -run B2YAMLEdit ./internal/polyforge/cli (from the repository root)"

// b2str is a Go string written to JSON losslessly: valid UTF-8 as itself,
// each byte of an invalid sequence (utf8.DecodeRuneInString's RuneError of
// width 1) as the lone surrogate escape \udcXX — the form text.ts's
// decodeGoString gives a Go string on the TS side.
type b2str string

func (s b2str) MarshalJSON() ([]byte, error) {
	b := []byte{'"'}
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(string(s[i:]))
		switch {
		case r == utf8.RuneError && w == 1:
			b = fmt.Appendf(b, `\udc%02x`, s[i])
		case r == '"' || r == '\\':
			b = append(b, '\\', byte(r))
		case r < 0x20 || r == 0x7f:
			b = fmt.Appendf(b, `\u%04x`, r)
		default:
			b = append(b, s[i:i+w]...)
		}
		i += w
	}
	return append(b, '"'), nil
}

// b2yeEdit is one editStepsYAML call: Text indexes the texts table.
type b2yeEdit struct {
	Text    int    `json:"text"`
	Project b2str  `json:"project"`
	Step    b2str  `json:"step"`
	Leaf    string `json:"leaf"`
	Param   b2str  `json:"param"`
	Value   b2str  `json:"value"`
	Set     bool   `json:"set"`
	Out     b2str  `json:"out"`
}

// b2yeLeaf is one stepLeafValue call: Value, or with Err the refusal text.
type b2yeLeaf struct {
	Key   b2str  `json:"key"`
	Leaf  string `json:"leaf"`
	Raw   b2str  `json:"raw"`
	Value b2str  `json:"value"`
	Err   b2str  `json:"err,omitempty"`
}

// b2yeModels is one parseModelList call: Items (null for a nil slice), or
// with Err the refusal text.
type b2yeModels struct {
	Raw   b2str   `json:"raw"`
	Items []b2str `json:"items"`
	Err   b2str   `json:"err,omitempty"`
}

// b2yeKey is one parseStepKey + isWorkspaceKey call.
type b2yeKey struct {
	Key       b2str  `json:"key"`
	OK        bool   `json:"ok"`
	Project   b2str  `json:"project"`
	Step      b2str  `json:"step"`
	Leaf      string `json:"leaf"`
	Param     b2str  `json:"param"`
	LeafName  string `json:"leaf_name"`
	Workspace bool   `json:"workspace"`
}

type b2yeDoc struct {
	Comment    string       `json:"comment"`
	Texts      []b2str      `json:"texts"`
	Edits      []b2yeEdit   `json:"edits"`
	LeafValues []b2yeLeaf   `json:"leaf_values"`
	ModelLists []b2yeModels `json:"model_lists"`
	StepKeys   []b2yeKey    `json:"step_keys"`
}

// b2yeTexts are the hand-written workspace files every key runs over.
func b2yeTexts() []string {
	dense := denseStepsYAML
	return []string{
		dense,
		"",
		"\n",
		"\n\n",
		"# only a comment\n",
		"steps:\n",
		"steps:",
		"steps: {}\n",
		"steps: ~\n",
		"steps:\n  # nothing yet\nother: 1\n",
		strings.ReplaceAll(dense, "\n", "\r\n"),
		strings.TrimSuffix(dense, "\n"),
		"steps:\n  alpha:\n    grill:\n      models: [\"pi:a\"]",
		"steps:\n  alpha: { grill: { models: [pi:a] }, code: { models: [pi:c] } }\n",
		"steps:\n  alpha:\n    fix: { models: [pi:a] }\nsummarize: { models: [] }\n",
		"steps: { alpha: { grill: { models: [a], skip: true } } }\n",
		"steps:\n  alpha:\n    default: { models: [\"pi:d\"] } # keep this\n    grill:\n      models: [\"pi:g\"] # line note\n",
		"steps:\n  alpha:\n    grill: { models: &m [\"pi:a\", 'pi:b', pi:c], skip: !!str true, params: { x: \"a\\nb\", y: *m, z: {}, w: [] } }\n",
		"steps:\n  alpha:\n    grill:\n      params: { depth: \"3\", mode: fast }\n      models: [\"pi:a\"]\n",
		"steps:\n  alpha:\n    grill:\n      params:\n        depth: \"3\"\n        # depth note\n      models: [\"pi:a\"]\n",
		"steps:\n  alpha:\n    grill:\n      params:\n        depth: \"3\"\n",
		"steps:\n  alpha:\n    review:\n      skip: true\n      by: human\n    grill:\n      by: human\n",
		"steps:\n  \"alpha\":\n    'grill':\n      models: [a]\n",
		"steps:\n    alpha:\n        grill:\n            models: [a]\n        code:\n            models: [b]\n",
		"steps:\n  alpha:\n    grill:\n      models: [a]\n\n# trailing comment\n\nother: 1\n",
		"summarize:\n  models: [x]\nsteps:\n  # only a comment\nmemory_policy: {}\n",
		"steps:\n\talpha:\n\t\tgrill:\n\t\t\tmodels: [a]\n",
		"steps:\n  alpha:\n\tgrill:\n      models: [a]\n",
		"---\nsteps:\n  alpha:\n    grill:\n      models: [\"pi:a\"]\n...\n",
		"--- # doc\nsteps:\n  alpha:\n    grill:\n      models: [a]\n---\nsteps:\n  beta: {}\n",
		"# 注释\nsteps:\n  项目:\n    grill:\n      models: [\"pi:é\"]  # 説明\n  alpha:\n    grill:\n      models: [\"😀\"]\n",
		"steps:\n  alpha:\n    grill:\n      models: [\"pi:\xff\"]\n# \xfe\xc3 bad bytes\n",
		"steps:\n  \xff:\n    grill:\n      models: [a]\n",
		"\ufeffsteps:\n  alpha:\n    grill:\n      models: [a]\n",
		"steps:\u00a0\n  alpha:\n    grill:\u0085\n      models: [a]\n",
		"steps:\n  alpha:\n    grill: { models: [a],\n      skip: true }\n",
		"steps:\n  alpha: {bad\n",
		"steps:\n  alpha: [a, b]\n",
		"steps:\n  alpha: { grill: [a] }\n",
		"steps:\n  alpha:x\n  beta: 1\n",
		"steps:\n  alpha:\n    grill:\n      models:\n        - a\n        - b\n      skip: false\n",
		"steps:\n  alpha:\n    grill: { models: [\"😀\", \"\\u00e9\", \"\\t\", \"a\\u2028b\", \"\\x41\"], params: { note: \"line1\\nline2\", lead: \" x\", bom: \"\\ufeffy\" } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { n: \"x\\n\\n\", m: \"\\n\", t: \"a\\tb\" } }\n",
		"steps:\n  alpha:\n    grill: { \"models\": [a], 'skip': true, ? by : human }\n",
		"steps:\n  alpha:\n    grill: { models: [!!str 1, !foo x, !<tag:example.com,2000:y> z, !!binary aGk=], params: !!map { a: !!int 1 } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { deep: { deeper: { x: 1 } }, empty: {} } } # \"quoted\" comment\n",
		"steps:\n  alpha:\n    grill: { models: [{ a: 1 }, [b, c]], skip: ~ }\n",
		"steps:\n  alpha:\n    grill: {}\n",
		"steps:\n  alpha:\n    grill:\n  beta:\n    fix:\n      models: [b]\n",
		"  steps:\n    alpha:\n      grill:\n        models: [a]\n",
		"steps:\n  alpha:\n    grill:\n      models: [a]\n  # alpha trailing\n# root trailing\n",
		"steps:\n  alpha:\n    # a comment\n\n    grill:\n      models: [a]\n\n    code:\n      skip: true\n",
		"steps: # the steps\n  alpha: # the project\n    grill: # the step\n      models: [a] # the models\n",
		"steps:\r\n  alpha:\r\n    grill: { models: [\"pi:a\"], skip: true }\r\n",
		"steps:\n  alpha:\n    grill:\n      models: [a]\n      models: [b]\n",
		"steps:\n  alpha:\n    grill:\n      params: {}\n",
		"steps:\n  alpha:\n    grill:\n      params: { depth: \"3\" }\n",
		"steps:\n  alpha:\n    grill:\n      params: { depth: \"3\" } # \"why\"\n      models: [a]\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { t: !%C3%A9 x } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { t: !%C0%AF x } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { t: !<%ED%A0%80> x } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { t: ! x, u: !! y } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { t: !<!> x, u: !<tag:yaml.org,2002:str> 1 } }\n",
		"steps:\n  alpha:\n    grill: { models: [" + strings.Repeat("\"pi:model-with-a-long-name\", ", 12) + "last], params: { long: \"" + strings.Repeat("word ", 40) + "end\", plain: " + strings.Repeat("w ", 60) + "z } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { k: &anchor-1_x v, l: *anchor-1_x, m: !!seq [], n: !!map {}, o: [[[]]], p: [{}] } }\n",
		"steps:\n  alpha:\n    grill: { models: [a], params: { \"\": empty, ? : novalue, [x]: seqkey, {y: z}: mapkey } }\n",
	}
}

// b2yeKeys are the addressed keys each text is edited at; value is the
// set value (stepLeafValue's shape for its leaf).
var b2yeKeys = []struct {
	k     stepKey
	value string
}{
	{stepKey{project: "alpha", step: "grill"}, `["claude:x", "pi:y"]`},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafModels}, `["pi:a"]`},
	{stepKey{project: "alpha", step: "code"}, `[]`},
	{stepKey{project: "alpha", step: "default"}, `["pi:new"]`},
	{stepKey{project: "alpha", step: "fix", leaf: stepLeafModels}, `["pi:f"]`},
	{stepKey{project: "beta", step: "fix"}, `["pi:f"]`},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafSkip}, "true"},
	{stepKey{project: "alpha", step: "review", leaf: stepLeafSkip}, "false"},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafBy}, "human"},
	{stepKey{project: "alpha", step: "review", leaf: stepLeafBy}, "human"},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafParams, param: "depth"}, `"5"`},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafParams, param: "mode"}, `"slow"`},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafParams, param: "new"}, `"x y"`},
	{stepKey{project: "gamma", step: "plan", leaf: stepLeafParams, param: "depth"}, `"1"`},
	{stepKey{project: "项目", step: "grill"}, `["pi:中"]`},
	{stepKey{project: "\xff", step: "grill"}, "[\"pi:\\xff\"]"},
	{stepKey{project: "alpha", step: "grill", leaf: stepLeafParams, param: "x"}, "\"\xfe\""},
	{stepKey{project: "zeta", step: "fix"}, `["pi:z"]`},
}

// b2yeRandFlow draws a flow node from a small grammar: scalars of every
// style (escapes, tags, anchors, aliases, non-ASCII), sequences, mappings.
type b2yeGen struct {
	r       *rand.Rand
	anchors []string
}

var (
	b2yePlain = []string{
		"a", "pi:a", "claude:x", "x y", "1", "0x1F", "1.5", "true", "no", "null", "~", "é", "中文", "😀",
		"a#b", "-a", "a-b", "2001-12-14", ".inf", "a'b", "<<", "models", "skip", "by", "params", "x:y",
		"a\tb", "a  b", "=", "-1", "0o7", "+12", "1_000", "Yes", "NULL", "ü:ö",
	}
	b2yeSingle = []string{
		"'a b'", "''", "'it''s'", "'#x'", "' lead'", "'trail '", "'pi:a'", "'😀'", "'a: b'", "'-'", "'1'",
		"'a\"b'", "'x, y'", "'[z]'", "'true'",
	}
	b2yeDouble = []string{
		`"a"`, `""`, `"\n"`, `"a\nb"`, `"a\tb"`, `"\u00e9"`, `"\x41"`, `"\U0001F600"`, `"line\r"`, `" lead"`,
		`"trail "`, `"a\\b"`, `"q\"q"`, `"\u2028"`, `"\u0085"`, `"\u00a0x"`, `"\ufeffbom"`, `"\0"`, `"\e"`,
		`"a\n\nb"`, `"a \nb"`, `"\nlead"`, `"trail\n"`, `"trail\n\n"`, `"#c"`, `"1"`, `"true"`, `"null"`,
		`"---"`, `"..."`, `"- x"`, `": x"`, `"? x"`, `"a: b"`, `"%x"`, `"\t"`, `"a #b"`, `"@at"`, `"x\u0007"`,
		`"\uFFFE"`, `"\u00ff"`, `"é\nü"`, `" \n "`, `"a\u2029b"`,
	}
	b2yeTagged = []string{
		"!!str 1", "!!int 1", "!!str", "!foo x", "!!float 1", "!<tag:x,2000:y> z", "!!binary aGk=",
		"!!null ~", "!!bool true", "!!str true", "!!int '1'", "!bar", "!!str \"q\"", "!%61b c",
	}
)

func (g *b2yeGen) pick(list []string) string { return list[g.r.IntN(len(list))] }

func (g *b2yeGen) scalar() string {
	switch g.r.IntN(10) {
	case 0, 1, 2, 3:
		return g.pick(b2yePlain)
	case 4, 5:
		return g.pick(b2yeSingle)
	case 6, 7, 8:
		return g.pick(b2yeDouble)
	default:
		return g.pick(b2yeTagged)
	}
}

func (g *b2yeGen) key() string {
	switch g.r.IntN(6) {
	case 0:
		return g.pick(b2yeSingle)
	case 1:
		return g.pick(b2yeDouble)
	default:
		return g.pick(b2yePlain[:28])
	}
}

func (g *b2yeGen) node(depth int) string {
	prefix := ""
	if g.r.IntN(10) == 0 {
		a := fmt.Sprintf("a%d", len(g.anchors))
		g.anchors = append(g.anchors, a)
		prefix = "&" + a + " "
	} else if len(g.anchors) > 0 && g.r.IntN(10) == 0 {
		return "*" + g.anchors[g.r.IntN(len(g.anchors))]
	}
	k := g.r.IntN(10)
	if depth <= 0 {
		k = 0
	}
	switch {
	case k < 6:
		return prefix + g.scalar()
	case k < 8:
		return prefix + g.seq(depth-1)
	default:
		return prefix + g.mapping(depth-1)
	}
}

func (g *b2yeGen) sep() string { return []string{", ", ",", " , "}[g.r.IntN(3)] }

func (g *b2yeGen) seq(depth int) string {
	n := g.r.IntN(4)
	items := make([]string, n)
	for i := range items {
		items[i] = g.node(depth)
	}
	open, close := "[", "]"
	if g.r.IntN(2) == 0 {
		open, close = "[ ", " ]"
	}
	if n == 0 {
		return "[]"
	}
	return open + strings.Join(items, g.sep()) + close
}

func (g *b2yeGen) mapping(depth int) string {
	n := g.r.IntN(4)
	if n == 0 {
		return "{}"
	}
	pairs := make([]string, n)
	for i := range pairs {
		pairs[i] = g.key() + ": " + g.node(depth)
	}
	return "{ " + strings.Join(pairs, g.sep()) + " }"
}

// b2yeRandomTexts are generated files whose steps entries are flow
// mappings: a step write expands them once (expandFlow / blockLines and
// yaml.Marshal of each value).
func b2yeRandomTexts() []string {
	g := &b2yeGen{r: rand.New(rand.NewPCG(0x286b2, 0x7e1d))}
	var out []string
	for i := 0; i < 420; i++ {
		g.anchors = nil
		var m string
		for {
			m = g.mapping(3)
			if m != "{}" {
				break
			}
		}
		if g.r.IntN(4) == 0 {
			m = strings.Replace(m, "{ ", "{ models: [\"pi:m\"], ", 1)
		}
		if g.r.IntN(5) == 0 {
			m += " # tail \"note\""
		}
		switch i % 3 {
		case 0:
			out = append(out, "steps:\n  p:\n    s: "+m+"\n")
		case 1:
			out = append(out, "steps:\n  p: { s: "+m+", t: "+g.mapping(2)+" }\n")
		default:
			out = append(out, "steps:\n  p:\n    s:\n      params: "+m+"\n")
		}
	}
	return out
}

var b2yeRandomKeys = []struct {
	k     stepKey
	value string
	set   bool
}{
	{stepKey{project: "p", step: "s"}, `["pi:z"]`, true},
	{stepKey{project: "p", step: "s", leaf: stepLeafSkip}, "true", true},
	{stepKey{project: "p", step: "s", leaf: stepLeafParams, param: "depth"}, `"2"`, true},
	{stepKey{project: "p", step: "s"}, "", false},
	{stepKey{project: "p", step: "s", leaf: stepLeafParams, param: "a"}, "", false},
	{stepKey{project: "p", step: "t", leaf: stepLeafSkip}, "", false},
}

var b2yeLeafCases = []struct{ key, leaf, raw string }{
	{"steps.p.s.params.x", stepLeafParams, "fast"},
	{"steps.p.s.params.x", stepLeafParams, ""},
	{"steps.p.s.params.x", stepLeafParams, "  a b  "},
	{"steps.p.s.params.x", stepLeafParams, "a\nb"},
	{"steps.p.s.params.x", stepLeafParams, "a\rb"},
	{"steps.p.s.params.x", stepLeafParams, "tab\there \"q\" \\ é 😀 \u2028 \x7f \x00"},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("x", 256)},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("x", 257)},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("é", 128)},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("é", 128) + "x"},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("😀", 64)},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("😀", 64) + "x"},
	{"steps.p.s.params.x", stepLeafParams, "\xff"},
	{"steps.p.s.params.x", stepLeafParams, "a\xc3"},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("\xff", 86)},
	{"steps.p.s.params.x", stepLeafParams, strings.Repeat("\xff", 257)},
	{"steps.p.s.by", stepLeafBy, "human"},
	{"steps.p.s.by", stepLeafBy, " human\t"},
	{"steps.p.s.by", stepLeafBy, "\u00a0human\u0085"},
	{"steps.p.s.by", stepLeafBy, "Human"},
	{"steps.p.s.by", stepLeafBy, ""},
	{"steps.p.s.by", stepLeafBy, "robot"},
	{"steps.p.s.by", stepLeafBy, "\xff"},
	{"steps.p.s.by", stepLeafBy, "人"},
	{"steps.p.s.skip", stepLeafSkip, "true"},
	{"steps.p.s.skip", stepLeafSkip, "false"},
	{"steps.p.s.skip", stepLeafSkip, " true\t"},
	{"steps.p.s.skip", stepLeafSkip, "\nfalse\r\n"},
	{"steps.p.s.skip", stepLeafSkip, "TRUE"},
	{"steps.p.s.skip", stepLeafSkip, "yes"},
	{"steps.p.s.skip", stepLeafSkip, ""},
	{"steps.p.s.skip", stepLeafSkip, "1"},
	{"steps.p.s.skip", stepLeafSkip, "tru\xffe"},
	{"steps.p.s.models", stepLeafModels, `["claude:x", "pi:y"]`},
	{"steps.p.s.models", "", "pi:a, pi:b"},
	{"steps.p.s.models", stepLeafModels, "[pi:a, 'pi:b', \"pi:c\"]"},
	{"steps.p.s.models", stepLeafModels, "[a, [b]]"},
	{"steps.p.s.models", stepLeafModels, "["},
	{"steps.p.s.models", stepLeafModels, ""},
	{"steps.p.s.models", stepLeafModels, "é, 😀, \xff, \"q\""},
	{"steps.p.s.models", stepLeafModels, "[\"\\u00e9\", '😀', \"\\x7f\"]"},
}

var b2yeModelRaws = []string{
	`["a","b"]`, `[a, b]`, "a,b", " a , , b ", "", "   ", "[]", "[ ]", "[", "]", "[a, [b]]", "[a: b]",
	"[1, true, null, ~, 1.5, 0x1F]", "[\"\xff\"]", "a,\xff", "[~]", "[ \"é\", '😀' ]", "[a] # c", "[a]\n[b]",
	"[a, b", "[\t]", "[&x a, *x]", "[!!int 1]", "[!!binary aGk=]", "[!!map {}]", "[{a: 1}]", "[a]x",
	"\u00a0[a]\u0085", "\u00a0a,b\u0085", "[a,,b]", "[a, b,]", "[,]", "[\"a\nb\"]", "['a''b']", "[a]\n",
	"[*x]", "[!!str]", "[\"\\ud800\"]", "[\"\\x\"]", "[a]\n---\n[b]", "[a] [b]", "[a]: b", "[[a]]",
	"[a, {b: c}]", "[? a]", "[a: ]", "[\"\\U0001F600\"]", "[%YAML 1.1]", "[a]\n...\n", "[\x00]", "[a\x00b]",
	"[\"a\" , 'b' ]", ",,,", ",a,", "a ,b, c ", "[" + strings.Repeat("[", 200) + "]",
	"[\ufeffa]", "\ufeff[a]", "[a\u2028b]", "[!foo a]", "[!<x> a]", "[!e!x a]", "[!!float x]",
}

var b2yeStepKeyRaws = []string{
	"steps.a.b.models", "steps.a.b.skip", "steps.a.b.by", "steps.a.b.params.x", "steps.a.b.params",
	"steps.a.b.params.x.y", "steps.a.b", "steps.a", "steps..b.models", "steps.a.b.harness",
	"steps.a.b.attrs", "summarize.models", "steps.", "steps", "", ".steps.a.b.models", "steps.a.b.models.",
	"Steps.a.b.models", "steps.项目.s.models", "steps.\xff.s.models", "steps.a.b.params..", "steps.a.b.params.",
	"steps.a.b.skip.x", "steps.default.task.models", "steps. .b.by", "steps.a.b.MODELS", "steps.a.b.params.x.",
	"memory_policy.default", "steps.a.b.c.d.e", "stepsx.a.b.models",
}

func b2yeBuild() b2yeDoc {
	doc := b2yeDoc{
		Comment: "Go's answers for the byte-preserving .polyforge.yaml step editor (internal/polyforge/cli/config_yaml_edit.go, polyforge#286 dev.29 B2). Written by " + b2YAMLEditRegen + "; replayed by packages/pf-core/test/config-yamledit.test.ts. Invalid UTF-8 bytes are lone surrogate escapes \\udcXX.",
	}
	texts := b2yeTexts()
	for _, text := range texts {
		ti := len(doc.Texts)
		doc.Texts = append(doc.Texts, b2str(text))
		for _, kc := range b2yeKeys {
			for _, set := range []bool{true, false} {
				value := ""
				if set {
					value = kc.value
				}
				doc.Edits = append(doc.Edits, b2yeEdit{
					Text: ti, Project: b2str(kc.k.project), Step: b2str(kc.k.step), Leaf: kc.k.leaf, Param: b2str(kc.k.param),
					Value: b2str(value), Set: set, Out: b2str(editStepsYAML(text, kc.k, value, set)),
				})
			}
		}
	}
	for _, text := range b2yeRandomTexts() {
		ti := len(doc.Texts)
		doc.Texts = append(doc.Texts, b2str(text))
		for _, kc := range b2yeRandomKeys {
			doc.Edits = append(doc.Edits, b2yeEdit{
				Text: ti, Project: b2str(kc.k.project), Step: b2str(kc.k.step), Leaf: kc.k.leaf, Param: b2str(kc.k.param),
				Value: b2str(kc.value), Set: kc.set, Out: b2str(editStepsYAML(text, kc.k, kc.value, kc.set)),
			})
		}
	}
	for _, c := range b2yeLeafCases {
		v, err := stepLeafValue(c.key, c.leaf, c.raw)
		lv := b2yeLeaf{Key: b2str(c.key), Leaf: c.leaf, Raw: b2str(c.raw), Value: b2str(v)}
		if err != nil {
			lv.Err = b2str(err.Error())
		}
		doc.LeafValues = append(doc.LeafValues, lv)
	}
	for _, raw := range b2yeModelRaws {
		items, err := parseModelList(raw)
		mv := b2yeModels{Raw: b2str(raw)}
		if items != nil {
			mv.Items = make([]b2str, len(items))
			for i, it := range items {
				mv.Items[i] = b2str(it)
			}
		}
		if err != nil {
			mv.Err = b2str(err.Error())
		}
		doc.ModelLists = append(doc.ModelLists, mv)
	}
	for _, raw := range b2yeStepKeyRaws {
		k, ok := parseStepKey(raw)
		doc.StepKeys = append(doc.StepKeys, b2yeKey{
			Key: b2str(raw), OK: ok, Project: b2str(k.project), Step: b2str(k.step), Leaf: k.leaf, Param: b2str(k.param),
			LeafName: k.leafName(), Workspace: isWorkspaceKey(raw),
		})
	}
	return doc
}

func b2yeEncode(t *testing.T) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(b2yeBuild()); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// TestB2YAMLEditVectorsAreCurrent: the committed vector file is what this
// Go editor answers for the inputs above.
func TestB2YAMLEditVectorsAreCurrent(t *testing.T) {
	want := b2yeEncode(t)
	if os.Getenv("PF_WRITE_B2_YAMLEDIT_VECTORS") == "1" {
		if err := os.MkdirAll(filepath.Dir(b2YAMLEditVecPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(b2YAMLEditVecPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(b2YAMLEditVecPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, b2YAMLEditRegen)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("conformance/tables/b2-yamledit-vectors.json is stale: run %s", b2YAMLEditRegen)
	}
}
