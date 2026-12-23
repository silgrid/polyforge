package test

// A live step agent must be refused at the daemon face; the probe helper is shared with w348.

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	// w53TaskID is the task id the fake task process carries (the shape
	// the plan pins: `task_` + 16 lowercase hex chars).
	w53TaskID = "task_0123456789abcdef"
	// w53ProbeSockEnv hands the daemon socket to the re-exec'd probe.
	w53ProbeSockEnv = "W53_TASK_PROBE_SOCK"
	// w53ProbeTokenEnv hands the probe the per-dispatch token it presents
	// (Authorization: Bearer); empty = none (the Go engine's agents carry
	// none: it classifies the peer by its process tree and markers).
	w53ProbeTokenEnv = "W53_PROBE_TOKEN"
)

// Only mounted writes exercise the intended boundary: the station can
// reject an agent before it even looks up the route.
type w53DaemonProbe struct {
	method, path, body string
}

func w53DaemonProbes() []w53DaemonProbe {
	return []w53DaemonProbe{
		{"POST", "/config/reload", ""},
		{"POST", "/ops/envs/set", `{"project":"e2e","env":"dev","name":"MODE","value":"test"}`},
		{"POST", "/ops/resume", ""},
		{"POST", "/ops/pause", ""},
		{"POST", "/jobs/wi_0000000000000000/claim", `{"priority":"normal"}`},
		{"POST", "/jobs/wi_0000000000000000/cancel", ""},
		{"POST", "/jobs/wi_0000000000000000/pause", ""},
		{"POST", "/jobs/wi_0000000000000000/resume-paused", ""},
		{"POST", "/jobs/wi_0000000000000000/wrap", ""},
		{"POST", "/jobs/wi_0000000000000000/answer", `{"answer_text":"yes","answered_by":"usr_x"}`},
		{"POST", "/jobs/wi_0000000000000000/overrides", `{"step":"fix","operator":"usr_x","param":{"name":"mode","value":"test"}}`},
		{"POST", "/profiles", `{"profile":"w53ghost"}`},
		{"POST", "/msg/ack", `{"id":"msg_0000000000000000"}`},
		{"POST", "/task/cancel/" + w53TaskID, `{}`},
		// (AC3): the analysis request a ticket's
		// filing makes is a write a task may not make either
		{"POST", "/analysis/enqueue", `{"work_item_id":"wi_x","project":"e2e"}`},
		// The owner's redo request is a write a task may not
		// make either; it sits behind the same step-origin guard.
		{"POST", "/analysis/redo", `{"work_item_id":"wi_x","project":"e2e"}`},
		// Only the running analysis task can write its own draft.
		{"POST", "/task/analysis-write", `{"content":"hijack"}`},
		{"POST", "/run/stop", `{"wi":"wi_0000000000000000"}`},
	}
}

// w53Do issues one raw request over the daemon socket and answers
// (status, body). A transport failure answers status 0 with the error text
// as the body, so the probe still prints a line per request.
func w53Do(sock, method, path, body, token string) (int, string) {
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}}
	c := &http.Client{Transport: tr, Timeout: 30 * time.Second}
	req, err := http.NewRequestWithContext(context.Background(), method, "http://daemon"+path, strings.NewReader(body))
	if err != nil {
		return 0, err.Error()
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(raw))
}

// TestTaskPeerProbeHelper is not a test: re-executed as the agent process by
// a dispatched step of TestStepProcessRefusedAtDaemonFace — it issues the probes,
// each carrying the token it was handed (w53ProbeTokenEnv), and prints one line each.
func TestTaskPeerProbeHelper(t *testing.T) {
	sock := os.Getenv(w53ProbeSockEnv)
	if sock == "" {
		t.Skip("helper process only: re-executed as an agent by the W53 face tests")
	}
	token := os.Getenv(w53ProbeTokenEnv)
	for _, p := range w53DaemonProbes() {
		code, body := w53Do(sock, p.method, p.path, p.body, token)
		fmt.Printf("W53 %s %s -> %d %s\n", p.method, p.path, code, body)
	}
}

// w53ProbeLines parses the helper's output into probe key -> answer
// ("W53 <method> <path>" -> "<status> <body>").
func w53ProbeLines(out string) map[string]string {
	lines := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "W53 ") {
			continue
		}
		if i := strings.Index(line, " -> "); i >= 0 {
			lines[line[:i]] = line[i+4:]
		}
	}
	return lines
}

// w53AssertAllRefused fails for every probe whose answer is not a 403
// carrying DAEMON-403.
func w53AssertAllRefused(t *testing.T, who string, lines map[string]string) {
	t.Helper()
	for _, p := range w53DaemonProbes() {
		key := "W53 " + p.method + " " + p.path
		got, ok := lines[key]
		if !ok {
			t.Errorf("%s: the %s got no answer (missing probe line)", key, who)
			continue
		}
		if !strings.HasPrefix(got, "403 ") {
			t.Errorf("%s from a %s must be refused 403; got %q", key, who, got)
			continue
		}
		if !strings.Contains(got, "DAEMON-403") {
			t.Errorf("%s refused with the wrong envelope; want DAEMON-403, got %q", key, got)
		}
	}
}

// TestStepProcessRefusedAtDaemonFace is the step half of the face gate
// (the step-identity assertion is
// kept, only how a process becomes a step changes): the probe runs INSIDE a
// real dispatched step — a fakepi `run` command re-executes this test
// binary as the probe helper and hands it the step's own token
// (PF_STEP_TOKEN, empty on the Go engine, whose guard knows the step by its
// process tree). Every mutating request it sends straight to the engine's
// socket must answer 403 with the DAEMON-403 envelope — on the Go engine by
// the peer's process tree, on the TS station by the live dispatch's token.
func TestStepProcessRefusedAtDaemonFace(t *testing.T) {
	self, err := filepath.Abs(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	// the step's shell injects the token it was handed; the journal keeps
	// this command line (unexpanded) and the probe's output, never a token
	probe := "env " + w53ProbeSockEnv + "=" + shellQuote(d.sock) +
		` ` + w53ProbeTokenEnv + `="${PF_STEP_TOKEN-}" ` +
		shellQuote(self) + " -test.run='^TestTaskPeerProbeHelper$' -test.count=1"
	wi := inst.newWI(t, "w53: a dispatched step probes the engine's face", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{probe}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	capDir := submitSessionPlan(t, d, wi)
	var run map[string]any
	waitUntil(t, 120*time.Second, "the step's probe command never ran", func() bool {
		for _, rec := range fakeJournal(t, capDir) {
			if rec["type"] == "run" && rec["cmd"] == probe {
				run = rec
				return true
			}
		}
		return false
	})
	out, _ := run["output"].(string)
	if code, ok := run["exit_code"].(float64); !ok || code != 0 {
		t.Fatalf("the probe inside the step exited %v:\n%s", run["exit_code"], out)
	}
	w53AssertAllRefused(t, "step process", w53ProbeLines(out))
	// the step itself is undisturbed: the work item runs to its end
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
}
