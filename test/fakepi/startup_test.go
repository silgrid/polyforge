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
