package test

// carries: conformance/tables/run-summary.schema.json, conformance/tables/run-summary.example.json, internal/contracttest/run_summary_schema_contract_test.go

// The run summary is one shape for its writer (the host at session end)
// and its readers (the metrics tool, the lane analysis): the example
// validates, every field says where its value comes from, the reason
// prefix table only names kinds the outcome enum has, and a document off
// the shape is refused.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

const runSummarySchema = "conformance/tables/run-summary.schema.json"
const runSummaryExample = "conformance/tables/run-summary.example.json"

func runSummaryRead(t *testing.T, rel string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return b
}

func runSummaryDecode(t *testing.T, raw []byte) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestRunSummaryExampleValidatesAndOffShapeIsRefused(t *testing.T) {
	c := jsonschema.NewCompiler()
	if err := c.AddResource("run-summary.schema.json", bytes.NewReader(runSummaryRead(t, runSummarySchema))); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("run-summary.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	example := runSummaryRead(t, runSummaryExample)
	if err := s.Validate(runSummaryDecode(t, example)); err != nil {
		t.Fatalf("the example is off the schema: %v", err)
	}
	for name, mutate := range map[string]func(m map[string]any){
		"another schema tag": func(m map[string]any) { m["schema"] = "pf-run-summary/2" },
		"an unknown field":   func(m map[string]any) { m["prompt"] = "x" },
		"a verdict review lacks": func(m map[string]any) {
			m["review"].(map[string]any)["rounds"].([]any)[0].(map[string]any)["verdict"] = "pass"
		},
		"a status outside the session ends": func(m map[string]any) {
			m["outcome"].(map[string]any)["status"] = "running"
		},
		"usage without its output": func(m map[string]any) {
			delete(m["usage"].(map[string]any)["total"].(map[string]any), "output")
		},
	} {
		m := runSummaryDecode(t, example).(map[string]any)
		mutate(m)
		if err := s.Validate(m); err == nil {
			t.Errorf("%s: the schema accepted it", name)
		}
	}
}

// Every property, at any depth, carries a description (the field's
// source) unless a $ref or a one-of names the definition that does.
func TestRunSummaryEveryFieldNamesItsSource(t *testing.T) {
	var schema map[string]any
	if err := json.Unmarshal(runSummaryRead(t, runSummarySchema), &schema); err != nil {
		t.Fatal(err)
	}
	var missing []string
	var walk func(path string, node map[string]any)
	walk = func(path string, node map[string]any) {
		props, _ := node["properties"].(map[string]any)
		for name, raw := range props {
			p, _ := raw.(map[string]any)
			d, _ := p["description"].(string)
			_, ref := p["$ref"]
			parentDescribed := node["description"] != nil
			if strings.TrimSpace(d) == "" && !ref && !parentDescribed {
				missing = append(missing, path+"."+name)
			}
			walk(path+"."+name, p)
			if items, ok := p["items"].(map[string]any); ok {
				walk(path+"."+name+"[]", items)
			}
			for _, alt := range anySlice(p["oneOf"]) {
				if m, ok := alt.(map[string]any); ok {
					walk(path+"."+name, m)
				}
			}
		}
	}
	walk("", schema)
	if len(missing) > 0 {
		slices.Sort(missing)
		t.Fatalf("fields without a source description: %v", missing)
	}
	desc, _ := schema["description"].(string)
	for _, want := range []string{"cumulative over its capsule", "every summary's outcome", "Numbers only"} {
		if !strings.Contains(desc, want) {
			t.Errorf("the schema description lacks %q", want)
		}
	}
}

func anySlice(v any) []any {
	s, _ := v.([]any)
	return s
}

func TestRunSummaryReasonPrefixesNameOutcomeKinds(t *testing.T) {
	var schema struct {
		Prefixes []struct {
			Prefix string `json:"prefix"`
			Kind   string `json:"kind"`
		} `json:"x-reason-prefixes"`
		Properties struct {
			Outcome struct {
				Properties struct {
					ReasonKind struct {
						Enum []string `json:"enum"`
					} `json:"reason_kind"`
				} `json:"properties"`
			} `json:"outcome"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(runSummaryRead(t, runSummarySchema), &schema); err != nil {
		t.Fatal(err)
	}
	kinds := schema.Properties.Outcome.Properties.ReasonKind.Enum
	if len(schema.Prefixes) == 0 || !slices.Contains(kinds, "other") {
		t.Fatalf("prefix table %v, kinds %v", schema.Prefixes, kinds)
	}
	// the prefixes are the engine's own reason texts: a reworded reason must move the table with it
	engine := map[string]string{
		"rework exhausted: ":                 "packages/pf-engine/src/stepcall/park.ts",
		"parked:rework-exhausted: ":          "packages/pf-engine/src/stepcall/park.ts",
		"the lane's rewind budget is spent:": "packages/pf-engine/src/driver/state/handoff.ts",
		"no usable model: ":                  "packages/pf-engine/src/driver/state/supervision.ts",
		"parked:":                            "packages/pf-engine/src/stepcall/park.ts",
	}
	for _, p := range schema.Prefixes {
		if p.Prefix == "" || p.Kind == "" || p.Kind == "other" || !slices.Contains(kinds, p.Kind) {
			t.Errorf("prefix %q → kind %q is not an outcome kind (%v)", p.Prefix, p.Kind, kinds)
		}
		src, ok := engine[p.Prefix]
		if !ok {
			t.Errorf("prefix %q: name the engine file that writes it in this test", p.Prefix)
			continue
		}
		if !strings.Contains(string(runSummaryRead(t, src)), p.Prefix) {
			t.Errorf("prefix %q is no longer in %s", p.Prefix, src)
		}
	}
	if len(engine) != len(schema.Prefixes) {
		t.Errorf("the test names %d prefixes, the table %d", len(engine), len(schema.Prefixes))
	}
}
