// carries: packages/execution/src/analysis/*, apps/pf/src/verbs/file/*, packages/workitem/src/verbs/file/*, packages/execution/src/workflow/prep.ts, packages/contract/src/contract/prep-report.ts

package test

// pf348_suggest_lane_e2e_test.go: a ticket filed for the analysis to suggest
// its lane, on processes only — the real AIHub, a station, the pf CLI and
// fakepi's task persona writing the report. `pf file create --suggest-lane`
// files it without a lane and schedules the analysis; the report suggests
// develop, so the station sends it to a person (needs_owner) with the
// suggestion in its comment; `pf file analysis confirm` binds develop and
// makes it ready in one write.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// pf348SuggestReport is a complete report whose ninth item suggests develop.
const pf348SuggestReport = "### 1. 改动范围\n\n- src/a.ts\n\n估算：app 新增 1 个文件、修改 2 个文件、单元 2 个\n组件：1 个（core）\n涉及路径：app:src/a.ts\n\n" +
	"### 2. 验收\n\n- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]\n\n" +
	"### 3. 断言旧行为的已有测试与文档\n\n无\n\n### 4. 与其他未完成票的依赖或冲突\n\n无\n\n### 5. 相关记忆\n\n无\n\n### 6. 风险\n\n无\n\n" +
	"### 7. 已定（原型验证）\n\n无\n\n### 8. 问人清单\n\n无\n\n### 9. 建议车道\n\n建议车道：develop\n\n改的是代码\n\n### 何时必须交回\n\n无\n"

func TestPF348SuggestLaneConfirmBindsTheSuggestion(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"),
		[]byte("steps:\n  e2e:\n    task: { models: ["+w286AnalysisModel+"] }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	plan, err := json.Marshal(map[string]any{"analysis_write": []string{pf348SuggestReport}, "report": "analysis written"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, "task.json"), plan, 0o644); err != nil {
		t.Fatal(err)
	}
	d.start()

	out, errOut, code := w286FilePf(t, inst, d.sock, "--json", "file", "create", "--project", v1Project, "--suggest-lane",
		"--goal", "pf348: the analysis suggests the lane", "--content", "## Acceptance\n\n- AC1 the button answers a click\n")
	if code != 0 {
		t.Fatalf("pf file create --suggest-lane: exit %d\nstdout: %s\nstderr: %s", code, out, errOut)
	}
	var created struct {
		ID         string         `json:"id"`
		BundleName *string        `json:"bundle_name"`
		Attrs      map[string]any `json:"attrs"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &created); err != nil || created.ID == "" {
		t.Fatalf("pf --json file create answered no id: %v\n%s", err, out)
	}
	wi := created.ID
	inst.trackWI(wi)
	if created.BundleName != nil && *created.BundleName != "" || created.Attrs["prep_lane"] != "suggest" {
		t.Fatalf("filed with lane %v and attrs %v, want no lane and prep_lane suggest", created.BundleName, created.Attrs)
	}
	if state, _, _, ok := w286AnalysisNote(errOut); !ok || state != "scheduled" {
		t.Fatalf("the analysis must be scheduled at create: ok=%v state=%q\nstderr: %s\ndaemon log: %s", ok, state, errOut, d.logTail())
	}

	// The station posts the question after the status PATCH, so one read must show both.
	var last string
	waitDeadline(t, 120*time.Second, func() string { return last }, func() bool {
		var detail struct {
			Status   string `json:"status"`
			Comments []struct {
				Body string `json:"body"`
			} `json:"comments"`
		}
		if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &detail); err != nil {
			t.Fatalf("read %s: %v", wi, err)
		}
		for _, c := range detail.Comments {
			if detail.Status == "needs_owner" && strings.Contains(c.Body, "[确认车道] 建议车道 develop") {
				return true
			}
		}
		last = fmt.Sprintf("%s: want needs_owner with the suggested lane develop, got %q and comments %+v", wi, detail.Status, detail.Comments)
		return false
	})

	out, errOut, code = w286FilePf(t, inst, d.sock, "--json", "file", "analysis", "confirm", wi, "--approve")
	if code != 0 {
		t.Fatalf("pf file analysis confirm: exit %d\nstdout: %s\nstderr: %s", code, out, errOut)
	}
	var confirmed struct {
		Status     string  `json:"status"`
		BundleName *string `json:"bundle_name"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &confirmed); err != nil {
		t.Fatalf("pf --json file analysis confirm: %v\n%s", err, out)
	}
	if confirmed.Status != "ready" || confirmed.BundleName == nil || *confirmed.BundleName != "develop" {
		t.Fatalf("confirm answered status %q lane %v, want ready on develop in the same write", confirmed.Status, confirmed.BundleName)
	}
}
