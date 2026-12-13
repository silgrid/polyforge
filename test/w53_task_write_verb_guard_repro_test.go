package test

// The CLI recognizes task markers; the station checks the dispatch token
// independently. A stale task and a live step must both be refused.

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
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
	// w53StaleTaskToken is a task token in the station's shape (pftk_ +
	// 43 base64url characters) that no dispatch was ever issued.
	w53StaleTaskToken = "pftk_" + "w53w53w53w53w53w53w53w53w53w53w53w53w53w53w" // 43 base64url characters
)

// w53TaskEnv builds the environment of one fake task process: the ambient
// env with every polyforge marker stripped (the test run itself may be a
// step or a task), plus exactly the two task markers. The daemon's guard
// walks the caller's own environ, so the markers must be on the probe
// process itself.
func w53TaskEnv(sock, daemonID string) []string {
	out := make([]string, 0, len(os.Environ())+3)
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		switch name {
		case "PF_WI_ID", "PF_TASK_ID", "PF_DAEMON_ID", "PF_DAEMON_SOCKET", "PF_STEP_TOKEN", "PF_TASK_TOKEN", w53ProbeSockEnv, w53ProbeTokenEnv:
			continue
		}
		out = append(out, kv)
	}
	return append(out,
		w53ProbeSockEnv+"="+sock,
		"PF_TASK_ID="+w53TaskID,
		"PF_DAEMON_ID="+daemonID,
		w53ProbeTokenEnv+"="+w53StaleTaskToken,
	)
}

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
		// polyforge#72 (AC3, review r1#3): the analysis request a ticket's
		// filing makes is a write a task may not make either
		{"POST", "/analysis/enqueue", `{"work_item_id":"wi_x","project":"e2e"}`},
		// polyforge#233: the owner's redo request is a write a task may not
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

// TestTaskPeerProbeHelper is not a test: re-executed as the agent
// process — by TestTaskProcessRefusedAtDaemonFace with the task markers,
// by a dispatched step of TestStepProcessRefusedAtDaemonFace — it
// issues the probes, each carrying the token it was handed
// (w53ProbeTokenEnv), and prints one machine-readable line each.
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

// TestTaskProcessRefusedAtDaemonFace is the gate: a process carrying
// PF_TASK_ID + PF_DAEMON_ID (and nothing else) talks the daemon's UDS face
// directly, bypassing the pf CLI entirely. Every mutating request must
// answer 403 with the DAEMON-403 envelope. RED on the claim-base tree: no
// task classification exists, so the same requests reach their handlers.
func TestTaskProcessRefusedAtDaemonFace(t *testing.T) {
	d, _ := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{v1Project}}})
	d.start()

	cmd := exec.Command(os.Args[0], "-test.run=^TestTaskPeerProbeHelper$", "-test.count=1")
	cmd.Env = w53TaskEnv(d.sock, d.machineID)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("the marker-carrying probe process failed: %v\n%s", err, out)
	}
	w53AssertAllRefused(t, "task process", w53ProbeLines(string(out)))
}

// TestStepProcessRefusedAtDaemonFace is the step half of the face gate
// (polyforge#286 dev.29 T0, plan-test §1.1: the step-identity assertion is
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

func TestTaskProcessWriteVerbsRefusedByCLI(t *testing.T) {
	// The CLI rejects tasks before parsing subcommands. The same argv in
	// its intended context must reach the wire, without performing a write.
	sock := filepath.Join(shortTmp(t, "guard"), "pf.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path == "/profiles" {
			fmt.Fprint(w, `{"profiles":[],"index":[]}`)
			return
		}
		http.Error(w, "control reached station", http.StatusServiceUnavailable)
	})}
	go srv.Serve(ln)
	t.Cleanup(func() { _ = srv.Close() })
	env := w113Env{noConn: true, socket: sock, extra: []string{
		"PF_TASK_ID=" + w53TaskID,
		"PF_DAEMON_ID=m-w53-e2e",
	}}

	verbs := [][]string{
		{"file", "create", "--project", "e2e", "--goal", "x"},
		{"file", "edit", "wi_x", "--goal", "y"},
		{"file", "dep", "add", "wi_x", "wi_y"},
		{"submit", "wi_x"},
		{"answer", "wi_x", "--text", "yes", "--by", "usr_x"},
		{"pause", "wi_x"},
		{"resume", "wi_x"},
		{"cancel", "wi_x"},
		{"pause", "--host"},
		{"resume", "--host"},
		{"ops", "envs", "set", "dev", "MODE=test", "--project", "e2e"},
		{"ops", "end-session", "wi_x", "--reason", "stuck"},
		{"override", "wi_x", "--step", "fix", "--param", "mode=test", "--by", "usr_x"},
		{"run", "stop", "wi_x"},
		{"wrap", "wi_x"},
		{"remember", "--project", "e2e", "--type", "fact.note", "--title", "t", "body"},
		{"msg", "send", "--to", "usr_x", "--text", "hi"},
		{"step", "handoff", "--status", "done", "--body", "-"},
		{"task", "cancel", w53TaskID},
		{"memory", "redact", "mem_x"},
		// polyforge#72 (AC3/AC6, review r1#3): an analysis task must never
		// confirm its own draft past the owner's gate
		{"file", "analysis", "confirm", "wi_x"},
	}
	for _, args := range verbs {
		control := w113Env{noConn: true, socket: sock}
		if args[0] == "step" {
			control.extra = []string{"PF_WI_ID=wi_x", "PF_DAEMON_ID=m-w53-e2e"}
		}
		out, code := w3PF(t, nil, control, "{}", args...)
		if calls.Swap(0) == 0 || code == 0 || !strings.Contains(out, "control reached station") {
			t.Errorf("pf %s did not reach the control station: exit %d, %q", args, code, out)
		}
		out, code = w3PF(t, nil, env, "{}", args...)
		if code != 1 || !strings.HasPrefix(out, "pf: DAEMON-403:") || !strings.Contains(out, "PF_TASK_ID="+w53TaskID) {
			t.Errorf("pf %s from a task must exit 1 with DAEMON-403 and task id; exit %d, %q", args, code, out)
		}
		if n := calls.Swap(0); n != 0 {
			t.Errorf("pf %s from a task sent %d requests before refusal", args, n)
		}
	}
}
