// carries: internal/polyforge/daemon/analysis_queue.go, internal/polyforge/daemon/analysis_write.go, packages/pf-station/src/analysis/*

package test

// w286_analysis_task_live_test.go (polyforge#286 dev.29 T0FIX, R6): the one
// scenario of the suite in which a LIVE analysis task runs. Every other
// fixture carries `## 分析 免分析` and so never reaches the analysis queue;
// with `pf task spawn` cut (D10) the analysis queue is the only source of a
// task, so without this scenario the task lane's black-box coverage is a
// seeded record read back (TestW123TaskListPromptSummary). The path runs on
// processes only, the same for the Go engine and the TS station:
//
//   - trigger: `pf file create` of an execution ticket on micro (a lane
//     that requires acceptance) whose body carries no `## 分析` — the CLI
//     asks the engine (POST /analysis/enqueue) and reports the task id on
//     stderr (Go internal/polyforge/cli/verbs_aihub.go scheduleAnalysisNotice,
//     TS packages/pf-cli/src/verbs/file/ops.ts analysisEnqueue);
//   - derive: the engine judges the ticket and spawns ONE task on
//     steps.e2e.task.models, prompted from the ticket (Go
//     internal/polyforge/daemon/analysis_queue.go analysisSpawn, TS
//     packages/pf-station/src/analysis/analysis_queue.ts); the harness is
//     fakepi's task persona (test/fakepi/task.go), scripted by
//     FAKEPI_PLANS/task.json;
//   - write back: the task writes two drafts through `pf task
//     analysis-write`; the engine binds the ticket from the task's record and
//     each write replaces the `## 分析` section under the unconfirmed marker
//     (Go daemon/analysis_write.go, TS analysis/analysis_write.ts);
//   - visible: `pf task show` and `pf task list` answer the completed task,
//     its report and the ticket it analyzed; the ticket (AIHub) carries the
//     last draft, unconfirmed.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// w286AnalysisModel is the one task candidate the scenario declares.
const w286AnalysisModel = "pi:w286-analysis/m"

// w286TaskIDRe is the task-id shape (`task_` + 16 lowercase hex).
var w286TaskIDRe = regexp.MustCompile(`^task_[0-9a-f]{16}$`)

// w286Task is the part of a task record (`pf task show --json`, one row
// of `pf task list --json`) the scenario reads.
type w286Task struct {
	ID   string `json:"id"`
	Spec struct {
		Project    string `json:"project"`
		Prompt     string `json:"prompt"`
		AnalysisOf string `json:"analysis_of"`
	} `json:"spec"`
	State          string `json:"state"`
	Candidate      string `json:"candidate"`
	TokensConsumed int64  `json:"tokens_consumed"`
	Report         string `json:"report"`
	Error          string `json:"error"`
	PromptSummary  string `json:"prompt_summary"`
	ReportTail     string `json:"report_tail"`
}

// w286FilePf runs one pf CLI as a human session at the install (the
// business face through v1BusinessCmd, the engine at sock) and answers its
// stdout, stderr and exit code apart: `pf file create` reports the
// analysis it scheduled on stderr only.
func w286FilePf(t *testing.T, inst *v1Install, sock string, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	home := t.TempDir()
	xdg := filepath.Join(home, ".config")
	if err := os.MkdirAll(xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + xdg,
		"PF_SERVER=" + inst.url,
		"PF_API_KEY=" + inst.adminKey,
		"PF_USER_ID=usr_root",
		"PF_DAEMON_SOCKET=" + sock,
	}
	v1BusinessCmd(t, cmd)
	var out, errOut strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), errOut.String(), code
}

// w286AnalysisNote answers the machine-readable analysis notice `pf --json
// file create` puts on stderr ({"analysis":{state, task_id, detail}}).
func w286AnalysisNote(stderr string) (state, taskID, detail string, ok bool) {
	for _, line := range strings.Split(stderr, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var note struct {
			Analysis *struct {
				State  string `json:"state"`
				TaskID string `json:"task_id"`
				Detail string `json:"detail"`
			} `json:"analysis"`
		}
		if json.Unmarshal([]byte(line), &note) == nil && note.Analysis != nil {
			return note.Analysis.State, note.Analysis.TaskID, note.Analysis.Detail, true
		}
	}
	return "", "", "", false
}

// w286TaskJournal answers fakepi's task-persona journal (FAKEPI_PLANS/
// task-journal.jsonl) for a failure message.
func w286TaskJournal(planDir string) string {
	raw, err := os.ReadFile(filepath.Join(planDir, "task-journal.jsonl"))
	if err != nil {
		return "(no task journal: " + err.Error() + ")"
	}
	return string(raw)
}

func TestW286FileCreateRunsALiveAnalysisTask(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	// the task lane's candidates: steps.e2e.task.models in the workspace yaml
	if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"),
		[]byte("steps:\n  e2e:\n    task: { models: ["+w286AnalysisModel+"] }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tag := strconv.FormatInt(time.Now().UnixNano(), 36)
	ticketMark := "W286-TICKET-" + tag
	draft1 := "1. 范围：W286-DRAFT1-" + tag
	draft2 := "1. 范围：W286-DRAFT2-" + tag + "\n2. 风险：无\n\n### 细节\n\n- the second draft replaces the first"
	reportMark := "W286-REPORT-" + tag
	// fakepi's task persona: every task dispatch of this install writes the
	// two drafts in order, then answers the report
	plan, err := json.Marshal(map[string]any{"analysis_write": []string{draft1, draft2}, "report": reportMark + ": analysis written"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, "task.json"), plan, 0o644); err != nil {
		t.Fatal(err)
	}
	d.start()

	// trigger: a fresh execution ticket with no analysis section
	content := "## Acceptance\n\n- AC1 " + ticketMark + " is analyzed before its submit — carried by fix\n"
	out, errOut, code := w286FilePf(t, inst, d.sock, "--json", "file", "create", "--project", v1Project,
		"--bundle", vehicleLane, "--goal", "w286: a live analysis task", "--content", content)
	if code != 0 {
		t.Fatalf("pf file create: exit %d\nstdout: %s\nstderr: %s", code, out, errOut)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &created); err != nil || created.ID == "" {
		t.Fatalf("pf --json file create answered no work item id: %v\n%s", err, out)
	}
	wi := created.ID
	state, taskID, detail, ok := w286AnalysisNote(errOut)
	if !ok || state != "scheduled" || !w286TaskIDRe.MatchString(taskID) {
		t.Fatalf("pf file create must schedule the ticket's analysis at once (state scheduled + a task id): ok=%v state=%q task=%q detail=%q\nstderr: %s\ndaemon log: %s",
			ok, state, taskID, detail, errOut, d.logTail())
	}
	if !strings.Contains(errOut, "分析已安排："+taskID) {
		t.Fatalf("the human notice must name the scheduled task %s; stderr: %s", taskID, errOut)
	}

	// derive + run: the task ends on its own
	var shown w286Task
	var lastShow string
	waitDeadline(t, 120*time.Second, func() string {
		return fmt.Sprintf("the analysis task %s never ended; last show: %s\ntask journal: %s\ndaemon log: %s",
			taskID, lastShow, w286TaskJournal(inst.planDir), d.logTail())
	}, func() bool {
		raw, err := engineCLI(d.sock, 30*time.Second, "task", "show", taskID)
		if err != nil {
			lastShow = err.Error()
			return false
		}
		lastShow = string(raw)
		shown = w286Task{}
		return json.Unmarshal(raw, &shown) == nil && shown.State != "" && shown.State != "running"
	})
	if shown.State != "completed" {
		t.Fatalf("the analysis task ended %s (error %q), want completed\nshow: %s\ntask journal: %s\ndaemon log: %s",
			shown.State, shown.Error, lastShow, w286TaskJournal(inst.planDir), d.logTail())
	}
	if shown.ID != taskID || shown.Spec.Project != v1Project || shown.Spec.AnalysisOf != wi {
		t.Fatalf("the task record must be the analysis of %s in %s: id %q project %q analysis_of %q", wi, v1Project, shown.ID, shown.Spec.Project, shown.Spec.AnalysisOf)
	}
	if shown.Candidate != w286AnalysisModel || shown.TokensConsumed <= 0 {
		t.Fatalf("the task must run on the declared candidate %s and be measured: candidate %q tokens %d", w286AnalysisModel, shown.Candidate, shown.TokensConsumed)
	}
	if !strings.Contains(shown.Spec.Prompt, ticketMark) {
		t.Fatalf("the analysis prompt must carry the ticket body (%s); prompt:\n%s", ticketMark, shown.Spec.Prompt)
	}
	if !strings.Contains(shown.Report, reportMark) {
		t.Fatalf("pf task show must answer the task's report (%s); report %q", reportMark, shown.Report)
	}

	// visible in the list: a bounded row, the ticket it analyzed
	raw, err := engineCLI(d.sock, 30*time.Second, "task", "list")
	if err != nil {
		t.Fatalf("pf task list: %v", err)
	}
	var list struct {
		Tasks []w286Task `json:"tasks"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("pf --json task list is not a {tasks:[...]} document: %v (%s)", err, raw)
	}
	var row *w286Task
	for i := range list.Tasks {
		if list.Tasks[i].ID == taskID {
			row = &list.Tasks[i]
		}
	}
	if row == nil {
		t.Fatalf("pf task list misses the analysis task %s: %s", taskID, raw)
	}
	if row.State != "completed" || row.Spec.AnalysisOf != wi || !strings.Contains(row.ReportTail, reportMark) || row.PromptSummary == "" {
		t.Fatalf("the list row must carry the completed analysis of %s, its report tail and a prompt summary: %+v", wi, *row)
	}
	if row.Spec.Prompt != "" || row.Report != "" {
		t.Fatalf("a list row carries no full prompt and no report body: %s", raw)
	}

	// written back: the ticket carries the LAST draft, unconfirmed
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get work item %s: %v", wi, err)
	}
	got := ""
	if item.Content != nil {
		got = *item.Content
	}
	for _, want := range []string{
		"## 分析",
		"<!-- pf:auto-analysis " + taskID + " unconfirmed -->",
		"W286-DRAFT2-" + tag,
		"- the second draft replaces the first",
		"- AC1 " + ticketMark, // the owner's own sections survive the write
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("the ticket's content misses %q after the task's writes:\n%s\ntask journal: %s", want, got, w286TaskJournal(inst.planDir))
		}
	}
	if strings.Contains(got, "W286-DRAFT1-"+tag) {
		t.Fatalf("each analysis-write replaces the section: the first draft must be gone:\n%s", got)
	}
	t.Logf("%s: analysis task %s completed on %s (%d tokens); the ticket now reads:\n%s",
		underTest.kind(), taskID, shown.Candidate, shown.TokensConsumed, got)
}
