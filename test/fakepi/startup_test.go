package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScriptedHandoffCarriesTheActualQuestionAndStatus(t *testing.T) {
	t.Chdir(t.TempDir())
	d := driveEnv{}
	d.writeEnvelope(planAction{ID: "work", Outcome: "incomplete", Blocker: map[string]any{"park": "question", "reason": "Which project?"}})
	raw, err := os.ReadFile(journalPath)
	if err != nil {
		t.Fatal(err)
	}
	var row struct{ Args []string }
	if err := json.Unmarshal([]byte(strings.Split(string(raw), "\n")[0]), &row); err != nil {
		t.Fatal(err)
	}
	if len(row.Args) != 5 || strings.Join(row.Args[:4], " ") != "handoff --status ask --body" || !strings.Contains(row.Args[4], "Which project?") {
		t.Fatalf("question handoff: %q", row.Args)
	}
}

func TestSessionDispatchSelectsStepWithoutDriverState(t *testing.T) {
	t.Chdir(t.TempDir())
	old := os.Args
	t.Cleanup(func() { os.Args = old })
	t.Setenv("PF_STEP", "work")
	t.Setenv("PF_ROUND", "3")
	t.Setenv("PF_WI_ID", "sample")
	for _, flag := range []string{"--session-id", "--resume"} {
		os.Args = []string{"agent", flag, "session", "--session-dir", "local"}
		got, ok := sessionDispatch("sample")
		if !ok || got.Step != "work" || got.SessionHandle != "session" || got.SpawnN != 3 || got.WorkItem != "sample" {
			t.Fatalf("%s: %+v", flag, got)
		}
	}
}

func TestSessionDispatchAcceptsAWokenRoundZero(t *testing.T) {
	t.Chdir(t.TempDir())
	old := os.Args
	t.Cleanup(func() { os.Args = old })
	t.Setenv("PF_STEP", "beta")
	t.Setenv("PF_ROUND", "0")
	t.Setenv("PF_WI_ID", "sample")
	os.Args = []string{"agent", "--session-id", "woken", "--session-dir", "local"}
	got, ok := sessionDispatch("sample")
	if !ok || got.Step != "beta" || got.WorkItem != "sample" || got.SpawnN != 1 {
		t.Fatalf("first woken spawn: %+v (%v)", got, ok)
	}
	os.Args = []string{"agent", "--session-id", "woken-2", "--session-dir", "local"}
	again, ok := sessionDispatch("sample")
	if !ok || again.SpawnN != 2 {
		t.Fatalf("second woken spawn: %+v (%v)", again, ok)
	}
	os.Args = []string{"agent", "--session-id", "formal", "--session-dir", "local"}
	t.Setenv("PF_ROUND", "3")
	formal, ok := sessionDispatch("sample")
	if !ok || formal.SpawnN != 3 {
		t.Fatalf("formal spawn keeps the round: %+v (%v)", formal, ok)
	}
}

func TestStateNamesTheLaunchedSession(t *testing.T) {
	out := capture(t)
	oldArgs, oldIn, oldDrive := os.Args, os.Stdin, drv
	t.Cleanup(func() { os.Args, os.Stdin, drv = oldArgs, oldIn, oldDrive })
	dir := t.TempDir()
	os.Args = []string{"pi", "--session-id", "example", "--session-dir", dir}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if _, err := w.WriteString("{\"type\":\"get_state\",\"id\":\"state\"}\n"); err != nil {
		t.Fatal(err)
	}
	w.Close()
	os.Stdin = r
	drv = &driveEnv{transcript: filepath.Join(dir, "example.jsonl")}
	serveRPC()
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected settled and state: %s", out)
	}
	var got struct {
		Type, Command, ID string
		Success           bool
		Data              struct{ SessionID, SessionFile string }
	}
	if json.Unmarshal([]byte(lines[1]), &got) != nil || got.Type != "response" || got.Command != "get_state" || got.ID != "state" || !got.Success || got.Data.SessionID != "example" || got.Data.SessionFile != drv.transcript {
		t.Fatalf("state: %+v", got)
	}
}
func TestButlerModelSelectionKeepsTheWorkspaceClean(t *testing.T) {
	t.Chdir(t.TempDir())
	plans := t.TempDir()
	t.Setenv("PF_ACTOR", "butler")
	t.Setenv("FAKEPI_PLANS", plans)
	d := driveEnv{}
	d.journal("set_model", map[string]any{"modelId": "chosen"})
	d.journal("set_thinking_level", map[string]any{"level": "high"})
	if _, err := os.Stat("logs"); !os.IsNotExist(err) {
		t.Fatalf("unexpected workspace logs: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(plans, journalPath))
	if err != nil || !strings.Contains(string(raw), `"modelId":"chosen"`) || !strings.Contains(string(raw), `"level":"high"`) {
		t.Fatalf("missing project model selection: %s (%v)", raw, err)
	}
}

func TestPiConfigureReturnsLevelsAndRecordsTheSelection(t *testing.T) {
	t.Chdir(t.TempDir())
	out := capture(t)
	oldIn, oldDrive := os.Stdin, drv
	t.Cleanup(func() { os.Stdin, drv = oldIn, oldDrive })
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if _, err := w.WriteString(`{"id":"m","type":"set_model","provider":"fixture","modelId":"one"}
{"id":"e","type":"set_thinking_level","level":"high"}
{"id":"s","type":"get_state"}
{"id":"l","type":"get_available_thinking_levels"}
`); err != nil {
		t.Fatal(err)
	}
	w.Close()
	os.Stdin = r
	drv = &driveEnv{spawnN: 3}
	serveRPC()
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 5 {
		t.Fatalf("missing configure response: %s", out)
	}
	var state struct {
		Data struct {
			Model         struct{ ID, Provider string }
			ThinkingLevel string
		}
	}
	if json.Unmarshal([]byte(lines[3]), &state) != nil || state.Data.Model.ID != "one" || state.Data.Model.Provider != "fixture" || state.Data.ThinkingLevel != "high" {
		t.Fatal(lines[3])
	}
	var response struct {
		Type, Command, ID string
		Success           bool
		Data              struct{ Levels []string }
	}
	if json.Unmarshal([]byte(lines[4]), &response) != nil || response.Type != "response" || response.Command != "get_available_thinking_levels" || response.ID != "l" || !response.Success || strings.Join(response.Data.Levels, ",") != "off,minimal,low,medium,high,xhigh" {
		t.Fatal(lines[4])
	}
	raw, err := os.ReadFile(journalPath)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, row)
	}
	if len(rows) != 2 || rows[0]["type"] != "set_model" || rows[0]["provider"] != "fixture" || rows[0]["modelId"] != "one" || rows[1]["type"] != "set_thinking_level" || rows[1]["level"] != "high" || rows[0]["spawn_n"] != float64(3) || rows[1]["spawn_n"] != float64(3) {
		t.Fatal(rows)
	}
}

func TestControlSetupPrecedesTheClaudeUserTurn(t *testing.T) {
	out := capture(t)
	for _, op := range []string{"initialize", "set_max_thinking_tokens"} {
		out.Reset()
		if !claudeControl(`{"type":"control_request","request_id":"setup","request":{"subtype":"` + op + `","thinking_display":"summarized"}}`) {
			t.Fatalf("control consumed as user: %s", op)
		}
		var got struct {
			Type     string
			Response struct {
				ID       string `json:"request_id"`
				Subtype  string
				Response map[string]any
			}
		}
		if json.Unmarshal(out.Bytes(), &got) != nil || got.Type != "control_response" || got.Response.ID != "setup" || got.Response.Subtype != "success" || got.Response.Response == nil {
			t.Fatalf("control: %+v", got)
		}
	}
	if claudeControl(`{"type":"user","message":{"role":"user","content":"run"}}`) {
		t.Fatal("lost first user message")
	}
}
