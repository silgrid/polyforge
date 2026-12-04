package main

// task_test.go: the task persona (task.go) engages only on an opted-in task
// dispatch, and plays one: each draft through `pf task analysis-write
// --content -` in order, then one measured report turn.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// setArgs swaps the process argv for the test.
func setArgs(t *testing.T, args ...string) {
	t.Helper()
	prev := os.Args
	os.Args = append([]string{"fakepi"}, args...)
	t.Cleanup(func() { os.Args = prev })
}

// taskArgv is the task lane's pi argv (task/dispatch.go innerArgv).
var taskArgv = []string{"-p", "--mode", "json", "--no-session", "--tools", "read,grep,find,ls,bash", "--model", "w286/m"}

func TestTaskPersonaIsOptIn(t *testing.T) {
	plans := t.TempDir()
	t.Setenv("FAKEPI_PLANS", plans)
	t.Setenv("PF_TASK_ID", "task_0123456789abcdef")
	setArgs(t, taskArgv...)
	if taskDispatchPlan() != nil {
		t.Fatal("SYMPTOM: a task dispatch with no task.json left the one-shot persona")
	}
	if err := os.WriteFile(filepath.Join(plans, taskPlanFile), []byte(`{"analysis_write":["d"],"report":"r"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	pl := taskDispatchPlan()
	if pl == nil || len(pl.AnalysisWrite) != 1 || pl.Report != "r" {
		t.Fatalf("an opted-in task dispatch must read its plan, got %+v", pl)
	}
	// not a task dispatch: the summarize one-shot (no --mode json), or no task identity
	setArgs(t, "-p", "--model", "w286/m")
	if taskDispatchPlan() != nil {
		t.Fatal("SYMPTOM: a `-p` dispatch without pi's json mode took the task persona")
	}
	setArgs(t, taskArgv...)
	t.Setenv("PF_TASK_ID", "")
	if taskDispatchPlan() != nil {
		t.Fatal("SYMPTOM: a dispatch without PF_TASK_ID took the task persona")
	}
}

func TestTaskPersonaWritesEachDraftThenAMeasuredReport(t *testing.T) {
	buf := capture(t)
	plans := t.TempDir()
	t.Setenv("FAKEPI_PLANS", plans)
	t.Setenv("PF_TASK_ID", "task_0123456789abcdef")
	setArgs(t, taskArgv...)
	// a recorder in place of the pf under test: one line per call, its
	// argv and the draft on its stdin
	calls := filepath.Join(t.TempDir(), "calls")
	rec := filepath.Join(t.TempDir(), "pf")
	script := "#!/bin/sh\nprintf '%s|%s|' \"$*\" \"$PF_TASK_ID\" >>" + calls + "\ntr '\\n' '~' >>" + calls + "\necho >>" + calls + "\n"
	if err := os.WriteFile(rec, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	prev := taskPf
	taskPf = func() string { return rec }
	t.Cleanup(func() { taskPf = prev })

	taskRun(&taskPlan{AnalysisWrite: []string{"1. first", "1. second\n2. more"}, Report: "R6 report"}, "# 工单\n\nbody\n")

	raw, err := os.ReadFile(calls)
	if err != nil {
		t.Fatal(err)
	}
	want := "task analysis-write --content -|task_0123456789abcdef|1. first\n" +
		"task analysis-write --content -|task_0123456789abcdef|1. second~2. more\n"
	if string(raw) != want {
		t.Fatalf("the drafts must go through `pf task analysis-write --content -` in order, the task id inherited:\n got %q\nwant %q", raw, want)
	}
	stops, texts := turns(t, buf.String())
	if len(texts) != 1 || texts[0] != "R6 report" || stops[0] != "" {
		t.Fatalf("one report turn must close the run, got stops %q texts %q", stops, texts)
	}
	measured := false
	for _, line := range strings.Split(buf.String(), "\n") {
		var r struct {
			Type  string `json:"type"`
			Usage *struct {
				Output int `json:"output"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(line), &r) == nil && r.Type == "message_update" && r.Usage != nil && r.Usage.Output > 0 {
			measured = true
		}
	}
	if !measured {
		t.Fatalf("SYMPTOM: the report turn carries no usage, so the task lane fails it as unmeasured:\n%s", buf.String())
	}
	journal, err := os.ReadFile(filepath.Join(plans, taskJournalFile))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"type":"task_spawn"`, `"prompt_headings":["# 工单"]`, `"type":"analysis_write"`, `"type":"task_end"`} {
		if !strings.Contains(string(journal), want) {
			t.Fatalf("the task journal misses %s:\n%s", want, journal)
		}
	}
}
