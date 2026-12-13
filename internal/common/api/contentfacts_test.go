package api

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestContentFactsMatchSummaryBytes(t *testing.T) {
	raw, err := os.ReadFile("../../../conformance/tables/workflow-func-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Docs []struct {
			Doc   string
			Facts json.RawMessage
		}
	}
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Docs) == 0 {
		t.Fatal("missing summary vectors")
	}
	for i, v := range vectors.Docs {
		var want bytes.Buffer
		if err := json.Compact(&want, v.Facts); err != nil {
			t.Fatal(err)
		}
		got, err := json.Marshal(ContentFactsOf(v.Doc))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want.Bytes()) {
			t.Errorf("doc %d: got %s, want %s", i, got, &want)
		}
	}
}

func TestAnalysisSectionPresence(t *testing.T) {
	for _, c := range []struct {
		doc  string
		want bool
	}{
		{"", false},
		{"## 背景\n\nan idea\n", false},
		{"## 分析\n", false},
		{"## 分析\n\n   \n\n## 其他\n\nx\n", false},
		{"## 背景\n\nan idea\n\n## 分析\n\n- 改动范围：internal/x\n", true},
		{"## 分析\n\n免分析（2026-11-14，owner 明确跳过）\n", true},
		{"## Analysis\n\nscope: one module\n", true},
		{"## analysis notes\n\nscope\n", true},
		{"## 分析（提交前）\n\n- scope\n", true},
		{"## 分析\n\n- scope\n\n## 其他\n\nnot part of the analysis section\n", true},
		{"## 分析\n\n## 其他\n\n## 分析\n\nreal content\n", false},
		{"## 分析\n\n- real content\n\n## 其他\n\n## 分析\n\n", true},
		{"### 分析\n\nno: level three is not the section heading\n", false},
		{"## Acceptance\n\n- AC1 x\n", false},
		{"## 验收\n\n- x\n", false},
	} {
		if got := ContentFactsOf(c.doc).Analysis; got != c.want {
			t.Errorf("%q: analysis = %v, want %v", c.doc, got, c.want)
		}
	}
}

func TestUnconfirmedMarkerBelongsToFirstAnalysisSection(t *testing.T) {
	const marker = "<!-- pf:auto-analysis task_0123456789abcdef unconfirmed -->"
	for _, c := range []struct {
		doc  string
		want bool
	}{
		{"## 分析\n" + marker + "\n### 1. 改动范围\n- internal/x\n## Acceptance\n- x", true},
		{"## 分析\n### 1. 改动范围\n- internal/x\n## Acceptance\n- x", false},
		{"## 分析\n\nsome text\n\n## 背景\n\n" + marker, false},
		{"## 分析\n\n免分析（2026-11-16，owner）\n", false},
		{"## 背景\n\nx\n", false},
		{"## Analysis\n\n# Next\n## 分析\n" + marker, false},
	} {
		if got := ContentFactsOf(c.doc).AnalysisUnconfirmed; got != c.want {
			t.Errorf("%q: unconfirmed = %v, want %v", c.doc, got, c.want)
		}
	}
}
