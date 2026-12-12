// carries: packages/pf-station/src/analysis/*, packages/workitem/src/workflow/analysisfacts.ts, internal/aihub/core/analysisfacts.go

package test

// pf431_analysis_facts_e2e_test.go: the facts an analysis report states
// about its work item reach AIHub, on processes only — the real AIHub, a
// station, the pf CLI and fakepi's task persona writing the report. A
// report whose item 1 carries the 组件 and 底层 lines leaves the work item
// with the reserved attrs components and foundational, as the report says;
// a report without the 底层 line leaves neither and the station logs why.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func pf431Report(item1 string) string {
	return "### 1. 改动范围\n\n- src/a.ts\n\n估算：app 新增 1 个文件、修改 2 个文件、单元 2 个\n" + item1 + "涉及路径：app:src/a.ts\n\n" +
		"### 2. 验收\n\n- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]\n\n" +
		"### 3. 断言旧行为的已有测试与文档\n\n无\n\n### 4. 与其他未完成票的依赖或冲突\n\n无\n\n### 5. 相关记忆\n\n无\n\n### 6. 风险\n\n无\n\n" +
		"### 7. 已定（原型验证）\n\n无\n\n### 8. 问人清单\n\n无\n\n### 9. 建议车道\n\n建议车道：develop\n\n改的是代码\n\n### 何时必须交回\n\n无\n"
}

func TestPF431AnalysisWritesTheReportedFacts(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"),
		[]byte("steps:\n  e2e:\n    task: { models: ["+w286AnalysisModel+"] }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := func(report string) {
		t.Helper()
		raw, err := json.Marshal(map[string]any{"analysis_write": []string{report}, "report": "analysis written"})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(inst.planDir, "task.json"), raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	file := func(goal string) string {
		t.Helper()
		out, errOut, code := w286FilePf(t, inst, d.sock, "--json", "file", "create", "--project", v1Project, "--suggest-lane",
			"--goal", goal, "--content", "## Acceptance\n\n- AC1 the button answers a click\n")
		if code != 0 {
			t.Fatalf("pf file create: exit %d\nstdout: %s\nstderr: %s", code, out, errOut)
		}
		var created struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &created); err != nil || created.ID == "" {
			t.Fatalf("pf --json file create answered no id: %v\n%s", err, out)
		}
		inst.trackWI(created.ID)
		// the analysis decides the ticket after the facts write: a person confirms the suggested lane
		inst.waitWIStatus(t, created.ID, "needs_owner", 120*time.Second)
		return created.ID
	}
	attrs := func(wi string) map[string]any {
		t.Helper()
		var v struct {
			Attrs map[string]any `json:"attrs"`
		}
		if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &v); err != nil {
			t.Fatalf("read %s: %v", wi, err)
		}
		return v.Attrs
	}

	plan(pf431Report("组件：2 个（app:web、core）\n底层：是（改了存储 schema）\n"))
	d.start()
	stated := file("pf431: the report states its facts")
	got := attrs(stated)
	if !reflect.DeepEqual(got["components"], []any{"app:core", "app:web"}) || got["foundational"] != true {
		t.Fatalf("the work item's facts are components %v foundational %v, want [app:core app:web] true\ndaemon log: %s",
			got["components"], got["foundational"], d.logTail())
	}

	plan(pf431Report("组件：1 个（core）\n"))
	silent := file("pf431: the report leaves out 底层")
	got = attrs(silent)
	if _, has := got["components"]; has {
		t.Fatalf("a report without the 底层 line must write no facts: attrs %v", got)
	}
	if _, has := got["foundational"]; has {
		t.Fatalf("a report without the 底层 line must write no facts: attrs %v", got)
	}
	log, err := os.ReadFile(d.logPath)
	if err != nil {
		t.Fatalf("the station log: %v", err)
	}
	if !strings.Contains(string(log), "analysis facts of "+silent+": not written") {
		t.Fatalf("the station must log why it wrote no facts for %s\ndaemon log: %s", silent, d.logTail())
	}
}
