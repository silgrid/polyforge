// carries: packages/execution/src/review/*, packages/contract/src/contract/change-scope.ts, packages/contract/src/contract/ticket-review.ts, apps/pf/src/verbs/file/*, apps/pf/src/verbs/exec/verbs_daemon.ts, internal/aihub/core/analysisfacts.go

package test

// ticket_review_e2e_test.go: a ticket's way to its first claim on processes
// only — the real AIHub, a station and the pf CLI: `pf file review` hands in
// the plan review, the owner's `pf submit` starts the lane, and the change
// scope the review checked holds a second ticket on the same component.

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	reviewPassed   = "审查方式：会话自查\n结论：通过\n"
	reviewRejected = "审查方式：会话自查\n结论：退回\n\n- AC1 没有覆盖空输入\n"
)

// reviewableContent is a body every machine check of `pf file review` accepts.
func reviewableContent(components string) string {
	return "**做什么：** 给演示仓库加一个按钮。\n**为什么：** 现在没有入口。\n**做完后：** 点按钮就能看到结果。\n\n" +
		"## 验收\n\n- AC1 按钮响应点击 (proof: `go test ./x`, run in demo; expect: PASS)\n\n" +
		"## 分析\n\n### 1. 改动范围\n\n" +
		"组件：" + components + "\n底层：否\n涉及路径：demo:src/a.ts\n"
}

// reviewTicket is what the review leaves on a work item.
type reviewTicket struct {
	Status     string         `json:"status"`
	Content    string         `json:"content"`
	BundleName string         `json:"bundle_name"`
	Attrs      map[string]any `json:"attrs"`
	Comments   []struct {
		Body string `json:"body"`
	} `json:"comments"`
}

func readReviewTicket(t *testing.T, inst *v1Install, wi string) reviewTicket {
	t.Helper()
	var v reviewTicket
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &v); err != nil {
		t.Fatalf("read %s: %v", wi, err)
	}
	return v
}

// fileUnbound files a ticket on no lane through pf and scripts its run.
func fileUnbound(t *testing.T, d *v1Daemon, goal, content string, actions []map[string]any) string {
	t.Helper()
	out := dPf(t, d, 0, "--json", "file", "create", "--project", v1Project, "--goal", goal, "--content", content)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &wi); err != nil || wi.ID == "" {
		t.Fatalf("file create answered %q: %v", out, err)
	}
	d.inst.trackWI(wi.ID)
	t.Cleanup(func() { killOrphans(wi.ID) })
	d.inst.setPlan(t, wi.ID, actions)
	prepareSessionPlan(t, d.inst, wi.ID)
	return wi.ID
}

func TestTicketReviewToClaim(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	setFixtureProject(t, d, map[string]any{"default_workflow": vehicleLane})

	// The body misses its 底层 line: the machine checks refuse it.
	good := reviewableContent("1 个（core）")
	wi := fileUnbound(t, d, "a ticket talked through", strings.Replace(good, "底层：否\n", "", 1), envelopeVehicle())
	unchanged := func(what string, before reviewTicket) {
		t.Helper()
		if now := readReviewTicket(t, inst, wi); now.Status != before.Status || now.Content != before.Content || now.BundleName != before.BundleName {
			t.Fatalf("%s changed the ticket:\nbefore %+v\nafter %+v", what, before, now)
		}
	}
	filed := readReviewTicket(t, inst, wi)
	if filed.Status != "draft" || filed.BundleName != "" {
		t.Fatalf("a filed ticket is %s on lane %q, want an unbound draft", filed.Status, filed.BundleName)
	}
	if code, out, errText := pfAs(t, d, "submit", wi); code == 0 || !strings.Contains(errText, "pf file review") {
		t.Fatalf("submitting a draft: exit %d %s %s, want a refusal naming pf file review", code, out, errText)
	}
	unchanged("a refused submit", filed)
	if code, out, errText := pfAs(t, d, "file", "review", wi, "--content", reviewPassed); code == 0 || !strings.Contains(errText, "底层") {
		t.Fatalf("reviewing a body without its 底层 line: exit %d %s %s, want a refusal naming the line", code, out, errText)
	}
	unchanged("a refused review", filed)

	// Sent back: the verdict is on the ticket, which stays an unbound draft.
	dPf(t, d, 0, "file", "edit", wi, "--content", good)
	dPf(t, d, 0, "file", "review", wi, "--content", reviewRejected)
	got := readReviewTicket(t, inst, wi)
	if got.Status != "draft" || got.BundleName != "" || !strings.Contains(got.Content, "## 方案审查") || !strings.Contains(got.Content, "结论：退回") {
		t.Fatalf("after a review that sent it back: %+v", got)
	}

	// Changed and passed: bound to the project's default workflow, waiting on its owner.
	dPf(t, d, 0, "file", "edit", wi, "--content", strings.Replace(got.Content, "按钮响应点击", "按钮响应点击，空输入时提示", 1))
	dPf(t, d, 0, "file", "review", wi, "--content", reviewPassed)
	got = readReviewTicket(t, inst, wi)
	if got.Status != "needs_owner" || got.BundleName != vehicleLane {
		t.Fatalf("after a passed review: status %s lane %q, want needs_owner on %s", got.Status, got.BundleName, vehicleLane)
	}
	if strings.Count(got.Content, "## 方案审查") != 1 || !strings.Contains(got.Content, "结论：通过") || strings.Contains(got.Content, "结论：退回") ||
		!strings.Contains(got.Content, "空输入时提示") {
		t.Fatalf("the passed verdict must replace the earlier one beside the changed plan:\n%s", got.Content)
	}
	if n := len(got.Comments); n == 0 || !strings.Contains(got.Comments[n-1].Body, "**做什么：**") || !strings.Contains(got.Comments[n-1].Body, "等你确认") {
		t.Fatalf("the ticket must say what it does and that it waits on its owner, comments %+v", got.Comments)
	}

	// The owner's go is one submit: ready, claimed and run on the bound lane.
	assertQueuedTarget(t, d, wi, dPf(t, d, 0, "submit", wi, "--approve"))
	assertSubmitClaim(t, d, wi, time.Now().Add(120*time.Second))
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	checkLaneRun(t, d, wi, showInstalled(t, d, vehicleLane).Pin, "fix", "review")
}

func TestReviewedFactsHoldTheSecondClaim(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	setFixtureProject(t, d, map[string]any{"default_workflow": vehicleLane})

	first := fileUnbound(t, d, "first on the shared component", reviewableContent("2 个（demo:ui、core）"), []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{"sleep 15"}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	second := fileUnbound(t, d, "second on the shared component", reviewableContent("1 个（core）"), envelopeVehicle())
	dPf(t, d, 0, "file", "review", first, "--content", reviewPassed)
	dPf(t, d, 0, "file", "review", second, "--skip", "这张小票不用审")
	for wi, want := range map[string][]any{first: {"demo:core", "demo:ui"}, second: {"demo:core"}} {
		got := readReviewTicket(t, inst, wi)
		if got.Status != "needs_owner" || !reflect.DeepEqual(got.Attrs["components"], want) || got.Attrs["foundational"] != false {
			t.Fatalf("%s after its review: status %s components %v foundational %v, want needs_owner %v false",
				wi, got.Status, got.Attrs["components"], got.Attrs["foundational"], want)
		}
	}
	if got := readReviewTicket(t, inst, second); !strings.Contains(got.Content, "免审查（") || !strings.Contains(got.Content, "这张小票不用审") {
		t.Fatalf("a skipped review must keep the owner's words:\n%s", got.Content)
	}

	dPf(t, d, 0, "submit", first, "--approve")
	assertSubmitClaim(t, d, first, time.Now().Add(120*time.Second))
	code, out, errText := pfAs(t, d, "submit", second, "--approve")
	if said := out + errText; code == 0 || (!strings.Contains(said, "CLAIM_HELD") && !strings.Contains(said, "component demo:core is taken by")) {
		t.Fatalf("submitting the second while the first runs: exit %d %s, want the component hold", code, said)
	}
	if a, b := inst.wiStatus(t, first), inst.wiStatus(t, second); a != "running" || b != "ready" {
		t.Fatalf("the first is %s and the second %s, want running and ready", a, b)
	}

	// Once the first is done the same submit goes through.
	inst.waitWIStatus(t, first, "done", 180*time.Second)
	dPf(t, d, 0, "submit", second)
	inst.waitWIStatus(t, second, "done", 180*time.Second)
}
