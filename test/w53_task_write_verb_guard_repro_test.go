package test

// w53_task_write_verb_guard_repro_test.go: (the re-established)
// reproduction for the ONE real gate the owner kept in scope
// (owner ruling 2026-10-26, mem_TdI0isaGmTgG): a task process carries
// PF_TASK_ID + PF_DAEMON_ID, and every write verb it attempts must be
// refused DAEMON-403 — at the daemon's UDS face (the gate a task cannot
// talk its way around) and through the real pf CLI.
//
// Baseline posture on the claim-base tree: the whole task lane and its
// guard are absent, so
//   - `pf <write verb>` with the task markers runs on and fails for an
//     unrelated reason (no mapping, no daemon socket, dead hub) — never
//     DAEMON-403, and `pf task spawn` is an unknown command;
//   - a marker-carrying process speaking the daemon's UDS face directly
//     is not classified as a task peer, so its writes are handled normally
//     (POST /config/reload answers 200, POST /shutdown shuts the daemon
//     down) instead of being refused 403.
//
// The file compiles, vets and gofmts against the tree as it stands today:
// it drives only the real pf binary, a real daemon UDS face and the
// existing e2e harness (w3PF/w113Env, w3NewDaemon). No implementation
// internal is read, so the fix is free to place the guard where it belongs.
//
// polyforge#286 dev.29 (T0): the engine under test may be the TS station,
// which knows an agent by the per-dispatch token it carries (PF_STEP_TOKEN /
// PF_TASK_TOKEN, sent as Authorization: Bearer), never by its process tree
// or its environment markers. The face probes therefore present an agent
// identity both engines read: the probe process carries the markers (the
// Go engine's peer classification) AND sends the token it was handed
// (w53ProbeTokenEnv). TestW53StepProcessRefusedAtDaemonFace runs the probe
// inside a real dispatched step, so on either engine it is a live step
// agent; TestW53TaskProcessRefusedAtDaemonFace's task process is not a
// live dispatch, so its token names none — the TS station refuses it
// before any route, the Go engine by the markers.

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

// w53DaemonProbe is one mutating UDS request a task process must not be
// able to deliver. The list covers the lifecycle write verbs the WI names
// (submit/answer/pause/resume/wrap, msg/config knobs, task spawn itself)
// plus /shutdown, the most destructive one.
type w53DaemonProbe struct {
	method, path, body string
}

func w53DaemonProbes() []w53DaemonProbe {
	return []w53DaemonProbe{
		{"POST", "/config/reload", ""},
		{"POST", "/ops/config", `{"auto":false}`},
		{"POST", "/jobs/wi_0000000000000000/pause", ""},
		{"POST", "/jobs/wi_0000000000000000/resume-paused", ""},
		{"POST", "/jobs/wi_0000000000000000/wrap", ""},
		{"POST", "/jobs/wi_0000000000000000/answer", `{"question_id":"q_x","answer":"yes","answered_by":"usr_x"}`},
		{"POST", "/decisions/dismiss", `{"all":true}`},
		{"POST", "/machine/role", `{"role":"interactive","force":true}`},
		// polyforge#286 dev.29: the Host's Cell lifecycle (add / apply a
		// Cell) — a human session's only; with `pf cell` gone this face is
		// where an agent could reach it
		{"POST", "/profiles", `{"profile":"w53ghost"}`},
		{"POST", "/messages/msg_0000000000000000/analyze", ""},
		{"POST", "/task/spawn", `{"project":"e2e","prompt":"x"}`},
		// polyforge#72 (AC3, review r1#3): the analysis request a ticket's
		// filing makes is a write a task may not make either
		{"POST", "/analysis/enqueue", `{"work_item_id":"wi_x","project":"e2e"}`},
		// polyforge#233: the owner's redo request is a write a task may not
		// make either; it sits behind the same step-origin guard.
		{"POST", "/analysis/redo", `{"work_item_id":"wi_x","project":"e2e"}`},
		// polyforge#72's one exception (AC3): /task/analysis-write is the
		// narrow write path a TASK peer may reach — the route itself still
		// refuses this fake task (it is no running analysis task of this
		// daemon) with the same DAEMON-403 envelope, never the guard's
		// wording: the refusal comes from the route's own binding check,
		// which is exactly the counter-example AC3 asks for.
		{"POST", "/task/analysis-write", `{"content":"hijack"}`},
		// last: the pre-guard daemon accepts it and stops serving, which
		// is exactly the observed baseline this file records
		{"POST", "/shutdown", ""},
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

// TestW53TaskPeerProbeHelper is not a test: re-executed as the agent
// process — by TestW53TaskProcessRefusedAtDaemonFace with the task markers,
// by a dispatched step of TestW53StepProcessRefusedAtDaemonFace — it
// issues the probes, each carrying the token it was handed
// (w53ProbeTokenEnv), and prints one machine-readable line each.
func TestW53TaskPeerProbeHelper(t *testing.T) {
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

// TestW53TaskProcessRefusedAtDaemonFace is the gate: a process carrying
// PF_TASK_ID + PF_DAEMON_ID (and nothing else) talks the daemon's UDS face
// directly, bypassing the pf CLI entirely. Every mutating request must
// answer 403 with the DAEMON-403 envelope. RED on the claim-base tree: no
// task classification exists, so the same requests reach their handlers.
func TestW53TaskProcessRefusedAtDaemonFace(t *testing.T) {
	d, _ := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{v1Project}}})
	d.start()

	cmd := exec.Command(os.Args[0], "-test.run=^TestW53TaskPeerProbeHelper$", "-test.count=1")
	cmd.Env = w53TaskEnv(d.sock, d.machineID)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("the marker-carrying probe process failed: %v\n%s", err, out)
	}
	w53AssertAllRefused(t, "task process", w53ProbeLines(string(out)))
}

// TestW53StepProcessRefusedAtDaemonFace is the step half of the face gate
// (polyforge#286 dev.29 T0, plan-test §1.1: the step-identity assertion is
// kept, only how a process becomes a step changes): the probe runs INSIDE a
// real dispatched step — a fakepi `run` command re-executes this test
// binary as the probe helper and hands it the step's own token
// (PF_STEP_TOKEN, empty on the Go engine, whose guard knows the step by its
// process tree). Every mutating request it sends straight to the engine's
// socket must answer 403 with the DAEMON-403 envelope — on the Go engine by
// the peer's process tree, on the TS station by the live dispatch's token.
func TestW53StepProcessRefusedAtDaemonFace(t *testing.T) {
	self, err := filepath.Abs(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	// the step's shell injects the token it was handed; the journal keeps
	// this command line (unexpanded) and the probe's output, never a token
	probe := "env " + w53ProbeSockEnv + "=" + shellQuote(d.sock) +
		` ` + w53ProbeTokenEnv + `="${PF_STEP_TOKEN-}" ` +
		shellQuote(self) + " -test.run='^TestW53TaskPeerProbeHelper$' -test.count=1"
	wi := inst.newWI(t, "w53: a dispatched step probes the engine's face", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{probe}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d.start()
	d.pf(t, "submit", wi)
	capDir := d.capsuleDir(wi)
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
	if code, _ := run["exit_code"].(float64); code != 0 {
		t.Fatalf("the probe inside the step exited %v:\n%s", run["exit_code"], out)
	}
	w53AssertAllRefused(t, "step process", w53ProbeLines(out))
	// the step itself is undisturbed: the work item runs to its end
	inst.waitWIStatus(t, wi, "wrapped", 120*time.Second)
}

// TestW53TaskProcessWriteVerbsRefusedByCLI is the CLI half: the real pf
// binary, carrying the task markers, attempts each write verb. Every
// invocation must exit non-zero carrying DAEMON-403. RED on the claim-base
// tree: the verbs run on and fail for unrelated reasons (no mapping, no
// daemon socket, dead hub) and `pf task spawn` is an unknown command.
func TestW53TaskProcessWriteVerbsRefusedByCLI(t *testing.T) {
	env := w113Env{noConn: true, extra: []string{
		// a dead loopback, so a leaked write fails fast and never reaches
		// a real hub; the guard must refuse before any connection anyway
		"PF_SERVER=http://127.0.0.1:1",
		"PF_TASK_ID=" + w53TaskID,
		"PF_DAEMON_ID=m-w53-e2e",
	}}

	verbs := [][]string{
		{"file", "create", "--project", "e2e", "--goal", "x"},
		{"file", "edit", "wi_x", "--goal", "y"},
		{"file", "dep", "add", "wi_x", "wi_y"},
		{"submit", "wi_x"},
		{"answer", "wi_x", "q_x", "yes"},
		{"pause", "wi_x"},
		{"resume", "wi_x"},
		{"wrap", "wi_x"},
		{"remember", "--project", "e2e", "--type", "fact.note", "--title", "t", "body"},
		{"msg", "send", "--to", "usr_x", "--text", "hi"},
		{"step", "handoff", "--status", "done", "--body", "-"},
		{"task", "spawn", "e2e", "x"},
		// polyforge#72 (AC3/AC6, review r1#3): an analysis task must never
		// confirm its own draft past the owner's gate
		{"file", "analysis", "confirm", "wi_x"},
	}
	for _, args := range verbs {
		out, code := w3PF(t, nil, env, "{}", args...)
		if code == 0 {
			t.Errorf("pf %s from a task process was accepted (exit 0): %q", strings.Join(args, " "), out)
			continue
		}
		if !strings.Contains(out, "DAEMON-403") {
			t.Errorf("pf %s from a task process must be refused DAEMON-403; exit %d, output %q",
				strings.Join(args, " "), code, out)
		}
	}
}
