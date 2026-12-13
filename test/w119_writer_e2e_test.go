package test

// carries: packages/hub/src/cells/proxy.ts, packages/execution/src/step/stepmem.ts, packages/execution/src/step/writerstamp.ts, apps/pf/src/verbs/step/verbs_step.ts

// w119_writer_e2e_test.go — polyforge#119 AC4, the end-to-end proof the
// unit faces cannot give: a real aihub and a real `pf daemon`, one
// project, one shared keyword, two writes — a human session's
// `pf remember` (through the daemon's /aihub proxy) and a step agent's
// `pf step remember` (the fakepi fix step runs it as a scripted command)
// — land with DIFFERENT writer kinds, each with its daemon-stamped
// detail object (session: the machine and the Cell; step: the work
// item, step, attempt and model of the calling dispatch, the model
// read back against the capsule's own execution record), and the human
// CLI's --writer-kind filter returns exactly the one row it names.

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// TestDaemonCLIWriterStampE2E is the AC4 scenario.
func TestDaemonCLIWriterStampE2E(t *testing.T) {
	inst := newV1Install(t)
	// the step's scripted `pf step remember` needs the real pf binary on
	// the step's command PATH
	commandPath := inst.binDir + string(os.PathListSeparator) + os.Getenv("PATH")
	d := newSessionDaemon(t, inst)
	optDaemonKeys("command_path = " + strconv.Quote(commandPath))(d)
	optHostChain()(d)
	d.start()

	// The human CLI's config: the daemon's workspace mapped to the
	// project (the placement verbs' mapping check, #113).
	cliCfg := filepath.Join(t.TempDir(), "cli.toml")
	if err := os.WriteFile(cliCfg, []byte("[workspace.\""+d.workspace+"\"]\nprojects = [\""+v1Project+"\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pfHuman := func(args ...string) string {
		t.Helper()
		cmd := exec.Command(inst.pfPath, append([]string{"--config", cliCfg}, args...)...)
		// NO PF_SERVER here: with it the harness would swap in the stand-in
		// cell front and send /aihub/* straight to the hub, bypassing the
		// real daemon whose writer stamp is the point; without it every
		// business call dials the daemon socket itself.
		cmd.Env = append(os.Environ(),
			"PF_USER_ID=usr_root",
			"PF_DAEMON_SOCKET="+d.sock,
		)
		v1BusinessCmd(t, cmd)
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			t.Fatalf("pf %v: %v (stdout %q stderr %q)", args, err, stdout.String(), stderr.String())
		}
		return stdout.String()
	}

	// The session write: `pf remember` through the daemon's /aihub proxy.
	const kw = "w119e2ewriter"
	out := pfHuman("remember", "--project", v1Project, "--type", "fact.note",
		"--title", "w119 session write", "the "+kw+" session row")
	var sessionID string
	if _, err := fmt.Sscanf(strings.TrimSpace(out), "stored %s", &sessionID); err != nil || !strings.HasPrefix(sessionID, "mem_") {
		t.Fatalf("session remember answer carries no memory id: %q", out)
	}

	// The step write: a work item on the micro lane whose fix step runs
	// `pf step remember` as its scripted command, then hands off.
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    v1Project,
		Goal:       "w119: the step writer stamp end to end",
		Content:    strPtr(v1AcceptanceContent),
		BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	wi := item.ID
	stepCmd := "pf step remember --type experience.wrap --title 'w119: the step write' 'the " + kw + " step row'"
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"session_turn": true,
		"by_step": map[string][]map[string]any{
			"fix":    {{"id": "fix", "run": []string{stepCmd}}},
			"review": {{"id": "review"}},
		},
	})
	inst.trackWI(wi)
	capsuleDir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	// on failure: the daemon log and the capsule's own records say why
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("daemon log tail:\n%s", d.logTail())
			for _, rel := range []string{"ledger.jsonl", "handoffs.jsonl"} {
				if raw, err := os.ReadFile(filepath.Join(capsuleDir, rel)); err == nil {
					t.Logf("%s:\n%s", rel, raw)
				}
			}
		}
	})
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	// Both writes are on the hub under the shared keyword.
	type hit struct {
		ID            string          `json:"id"`
		WriterKind    *string         `json:"writer_kind"`
		WriterDetails json.RawMessage `json:"writer_details"`
	}
	var hits []hit
	waitDeadline(t, 30*time.Second, func() string {
		return fmt.Sprintf("the two %s writes never both landed (have %d)", kw, len(hits))
	}, func() bool {
		hits = nil
		var page struct {
			Items []hit `json:"items"`
		}
		path := "/api/v1/memories/search?project=" + url.QueryEscape(v1Project) + "&q=" + url.QueryEscape(kw) + "&excerpt=1"
		if err := inst.client.Do("GET", path, nil, &page); err != nil {
			return false
		}
		hits = page.Items
		return len(hits) == 2
	})
	var sessionRow, stepRow *hit
	for i := range hits {
		if hits[i].ID == sessionID {
			sessionRow = &hits[i]
		} else {
			stepRow = &hits[i]
		}
	}
	if sessionRow == nil || stepRow == nil {
		t.Fatalf("the two rows are not the session %s and another one: %+v", sessionID, hits)
	}

	// The session row: kind session, the daemon's machine and Cell.
	if sessionRow.WriterKind == nil || *sessionRow.WriterKind != "session" {
		t.Fatalf("session row writer_kind = %v, want session", sessionRow.WriterKind)
	}
	var sessDetails map[string]any
	if err := json.Unmarshal(sessionRow.WriterDetails, &sessDetails); err != nil {
		t.Fatalf("session writer_details: %v (%s)", err, sessionRow.WriterDetails)
	}
	if sessDetails["machine"] != d.machineID || sessDetails["cell"] != "default" {
		t.Fatalf("session writer_details = %v, want machine %q cell default", sessDetails, d.machineID)
	}

	// The step row: kind step, the calling dispatch's identity. The model
	// and attempt are checked against the start event and the completed
	// session's handoff, both independent of the memory write.
	if stepRow.WriterKind == nil || *stepRow.WriterKind != "step" {
		t.Fatalf("step row writer_kind = %v, want step", stepRow.WriterKind)
	}
	var stepDetails map[string]any
	if err := json.Unmarshal(stepRow.WriterDetails, &stepDetails); err != nil {
		t.Fatalf("step writer_details: %v (%s)", err, stepRow.WriterDetails)
	}
	if stepDetails["work_item"] != wi || stepDetails["step"] != "fix" {
		t.Fatalf("step writer_details = %v, want work item %s step fix", stepDetails, wi)
	}
	rows := func(name string) []string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(capsuleDir, name))
		if err != nil {
			t.Fatal(err)
		}
		return strings.Split(strings.TrimSpace(string(raw)), "\n")
	}
	var session string
	for _, line := range rows("ledger.jsonl") {
		var entry struct {
			Change struct{ Kind, Step, Session, Model string }
		}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatal(err)
		}
		c := entry.Change
		if c.Kind == "step.started" && c.Step == "fix" {
			if session != "" || c.Session == "" || c.Model == "" || c.Model != stepDetails["model"] {
				t.Fatalf("expected one fix session matching writer model %v, got %+v", stepDetails["model"], c)
			}
			session = c.Session
		}
	}
	matched := false
	for _, line := range rows("handoffs.jsonl") {
		var h struct {
			Step, Session, Status string
			Round                 int
		}
		if err := json.Unmarshal([]byte(line), &h); err != nil {
			t.Fatal(err)
		}
		if h.Step == "fix" && h.Session == session && session != "" && h.Status == "done" && h.Round > 0 && float64(h.Round) == stepDetails["attempt"] {
			matched = true
		}
	}
	if !matched {
		t.Fatalf("no completed fix handoff for session %q and attempt %v", session, stepDetails["attempt"])
	}

	// The human CLI's filter, through the real daemon proxy: --writer-kind
	// step returns only the step row, session only the session row.
	stepOut := pfHuman("recall", "--project", v1Project, "--writer-kind", "step", kw)
	if !strings.Contains(stepOut, "1 hit(s)") || !strings.Contains(stepOut, stepRow.ID) || strings.Contains(stepOut, sessionID) {
		t.Fatalf("recall --writer-kind step = %q, want only %s", stepOut, stepRow.ID)
	}
	sessOut := pfHuman("recall", "--project", v1Project, "--writer-kind", "session", kw)
	if !strings.Contains(sessOut, "1 hit(s)") || !strings.Contains(sessOut, sessionID) || strings.Contains(sessOut, stepRow.ID) {
		t.Fatalf("recall --writer-kind session = %q, want only %s", sessOut, sessionID)
	}
}
