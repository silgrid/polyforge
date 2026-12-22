// carries: packages/session/src/runtime/proc/*, packages/session/src/pi-extensions/subagents/*, packages/session/src/adapters/pi.ts, packages/execution/src/tools/*

package test

// Real Pi and its bundled Agent extension use a loopback model service.
// The successor keeps the ticket open across the first step's cleanup. The
// worker pi runs a bash that leaves a setsid'd, marked sleep behind
// (the ticket's escapee shape); after the lane wraps, nothing carrying
// the work item's PF_WI_ID (+ this daemon's PF_DAEMON_ID) may be alive,
// while three foreign shapes — the same WI under another daemon, the
// same daemon under another WI, and an unmarked process whose cwd sits
// inside the capsule — must all survive.
//
// Linux must run (the owner's Q7 ruling); macOS is not required in the
// same round. A missing real pi on Linux is a loud failure, never a
// skip.

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// lifecycleHandoffBody carries BOTH heading sets (the daemon checks the
// step's told language; a bilingual body satisfies either).
const lifecycleHandoffBody = `### Conclusion
The production-path lifecycle proof ran.

### The question this step answers
Does a normal hand-off leave no marked process behind?

### What was done
Called the subagent tool, which left a setsid'd marked sleep behind, then handed off.

### Decisions and why
none

### Verification
the deterministic model service scripted this step.

### Problems and risks found
none

### For downstream, and what is open
none

### 结论
生产路径生命周期证明已运行。

### 这一步要回答什么
正常交接后是否留下带标记的残留进程。

### 做了什么
调用 subagent 工具留下一个 setsid 的带标记 sleep，然后交接。

### 关键决定和理由
none

### 验证
确定性模型服务编排了本步骤。

### 发现的问题和风险
none

### 给下游与未决
none
`

func writeLifecycleLane(t *testing.T, wfDir string) {
	t.Helper()
	dir := filepath.Join(wfDir, vehicleLane)
	if err := os.MkdirAll(filepath.Join(dir, "steps"), 0755); err != nil {
		t.Fatal(err)
	}
	lane := `---
format: 1
lane: ` + vehicleLane + `
summary: Check worker lifetime across two sessions
steps:
  - {id: solo, run: session, brief: steps/solo.md}
  - {id: second, run: session, brief: steps/second.md}
---
Run solo, then second.
`
	w25e2eWrite(t, dir, "LANE.md", lane)
	for _, name := range []string{"solo", "second"} {
		w25e2eWrite(t, dir, "steps/"+name+".md", "Run the scripted proof and hand off done.\n")
	}

}

// lifecycleModelService is the local deterministic model service: an
// anthropic-messages SSE endpoint whose answers are scripted per role
// (the step vs its worker — the worker's prompt opens with "Task:") and
// turn, so a real pi walks exactly the chain the scenario needs, no
// credentials, no network beyond loopback.
type lifecycleModelService struct {
	mu          sync.Mutex
	stepTurns   int
	workerTurns int
	url         string
}

func newLifecycleModelService(t *testing.T) *lifecycleModelService {
	t.Helper()
	m := &lifecycleModelService{}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	m.url = "http://" + ln.Addr().String()
	srv := &http.Server{Handler: http.HandlerFunc(m.serve)}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return m
}

// anyUserTextStartsWith reports whether ANY user message of the
// conversation opens with the prefix: the worker's conversation carries
// its "Task: …" prompt in its history on EVERY request (the step's does
// not), so the role holds for the tool-result turns too — a last-message
// check misclassifies those and drifts the turn scripts between the two
// conversations.
func anyUserTextStartsWith(body map[string]any, prefix string) bool {
	msgs, _ := body["messages"].([]any)
	for _, m := range msgs {
		msg, _ := m.(map[string]any)
		if msg == nil || msg["role"] != "user" {
			continue
		}
		switch c := msg["content"].(type) {
		case string:
			if strings.HasPrefix(strings.TrimSpace(c), prefix) {
				return true
			}
		case []any:
			for _, blk := range c {
				bm, _ := blk.(map[string]any)
				if bm == nil {
					continue
				}
				if t, ok := bm["text"].(string); ok && strings.HasPrefix(strings.TrimSpace(t), prefix) {
					return true
				}
			}
		}
	}
	return false
}

func (m *lifecycleModelService) serve(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		w.WriteHeader(400)
		return
	}
	m.mu.Lock()
	worker := anyUserTextStartsWith(body, "Task:")
	if worker {
		m.workerTurns++
	} else {
		m.stepTurns++
	}
	stepTurns, workerTurns := m.stepTurns, m.workerTurns
	m.mu.Unlock()

	type block struct {
		kind string // "text" | "tool_use"
		id   string
		name string
		text string // a text block, or the tool_use input JSON
	}
	var blk block
	switch {
	case worker && workerTurns == 1:
		// Only the shell that started the background process knows its pid.
		blk = block{kind: "tool_use", id: "toolu_w1", name: "bash",
			text: `{"command":"bash -c 'setsid sleep 600 >/dev/null 2>&1 & echo $! > pf200-grandchild.pid'; echo spawned"}`}
	case worker:
		blk = block{kind: "text", text: "worker finished"}
	case stepTurns == 1:
		blk = block{kind: "tool_use", id: "toolu_s1", name: "Agent",
			text: `{"description":"Test detached process cleanup","prompt":"Task: leave a detached marked sleep behind, then finish"}`}
	case stepTurns == 2, stepTurns == 4:
		input, _ := json.Marshal(map[string]string{"command": "pf step handoff --status done --body - <<'PFEORF'\n" + lifecycleHandoffBody + "PFEORF\n"})
		blk = block{kind: "tool_use", id: "toolu_s" + fmt.Sprint(stepTurns), name: "bash", text: string(input)}
	case stepTurns == 3:
		// Hold the successor open to distinguish step cleanup from ticket cleanup.
		blk = block{kind: "tool_use", id: "toolu_s3", name: "bash",
			text: `{"command":"echo running > pf200-step2.running; for i in $(seq 1 4); do sleep 2; done; echo done > pf200-step2.finished"}`}
	default:
		blk = block{kind: "text", text: "handed off"}
	}

	w.Header().Set("content-type", "text/event-stream")
	fe := func(event string, obj map[string]any) {
		blob, _ := json.Marshal(obj)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, blob)
	}
	flusher, _ := w.(http.Flusher)
	flush := func() {
		if flusher != nil {
			flusher.Flush()
		}
	}
	fe("message_start", map[string]any{"type": "message_start", "message": map[string]any{
		"id": "msg_lifecycle", "type": "message", "role": "assistant", "model": "m",
		"content": []any{}, "stop_reason": nil,
		"usage": map[string]any{"input_tokens": 1, "output_tokens": 1}}})
	flush()
	if blk.kind == "text" {
		fe("content_block_start", map[string]any{"type": "content_block_start", "index": 0,
			"content_block": map[string]any{"type": "text", "text": ""}})
		fe("content_block_delta", map[string]any{"type": "content_block_delta", "index": 0,
			"delta": map[string]any{"type": "text_delta", "text": blk.text}})
	} else {
		fe("content_block_start", map[string]any{"type": "content_block_start", "index": 0,
			"content_block": map[string]any{"type": "tool_use", "id": blk.id, "name": blk.name, "input": map[string]any{}}})
		fe("content_block_delta", map[string]any{"type": "content_block_delta", "index": 0,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": blk.text}})
	}
	flush()
	fe("content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
	stop := "end_turn"
	if blk.kind == "tool_use" {
		// the wire protocol: a tool_use answer stops FOR the tools to run
		stop = "tool_use"
	}
	fe("message_delta", map[string]any{"type": "message_delta",
		"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil},
		"usage": map[string]any{"output_tokens": 1}})
	fe("message_stop", map[string]any{"type": "message_stop"})
	flush()
}

func (m *lifecycleModelService) calls() (step, worker int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stepTurns, m.workerTurns
}

// lifecycleMarkedProcs answers the live pids whose environment carries
// BOTH this WI's and this daemon's markers — the same fact the daemon's
// layer-4 sweep works from.
func lifecycleMarkedProcs(t *testing.T, wi, daemon string) []int {
	t.Helper()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}
	var out []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 1 {
			continue
		}
		if !lifecycleProcLive(pid) {
			continue
		}
		env, err := os.ReadFile(filepath.Join("/proc", e.Name(), "environ"))
		if err != nil {
			continue
		}
		var hasWI, hasD bool
		for _, kv := range strings.Split(string(env), "\x00") {
			switch kv {
			case "PF_WI_ID=" + wi:
				hasWI = true
			case "PF_DAEMON_ID=" + daemon:
				hasD = true
			}
		}
		if hasWI && hasD {
			out = append(out, pid)
		}
	}
	return out
}

func lifecycleProcLive(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	rest := string(b)
	if i := strings.LastIndex(rest, ")"); i >= 0 {
		rest = rest[i+2:]
	}
	fields := strings.Fields(rest)
	return len(fields) > 0 && fields[0] != "Z"
}

// TestPiSubagentProductionHandoffCleanup: the real chain, the real
// escapee, and the zero-residue claim after a NORMAL hand-off.
func TestPiSubagentProductionHandoffCleanup(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the owner's Q7 ruling: the production lifecycle proof must run on Linux; macOS is not required in the same round")
	}
	piBin, err := exec.LookPath("pi")
	if err != nil {
		t.Fatalf("a real pi is required for the production lifecycle proof: %v", err)
	}

	inst := newV1Install(t)
	srv := newLifecycleModelService(t)

	// Both the operator and the isolated step profile can only select the loopback service.
	opDir := t.TempDir()
	models := map[string]any{"providers": map[string]any{
		"acme": map[string]any{
			"baseUrl": srv.url, "api": "anthropic-messages", "apiKey": "lifecycle",
			"models": []any{map[string]any{"id": "m"}},
		}}}
	blob, _ := json.Marshal(models)
	if err := os.WriteFile(filepath.Join(opDir, "models.json"), blob, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(opDir, "auth.json"), []byte(`{"acme":{"type":"api_key","key":"lifecycle"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Keep the accepted ticket's lane name while pinning the two proof steps.
	wf := strippedWorkflowsDir(t, filepath.Join(v1Root(t), "workflows"))
	writeLifecycleLane(t, wf)
	inst.strippedWF = wf

	home := t.TempDir()
	// The project session uses fakepi; both step sessions must execute real Pi.
	mux := filepath.Join(t.TempDir(), "pi")
	script := fmt.Sprintf("#!/bin/sh\nif [ -n \"$PF_STEP\" ]; then exec %q \"$@\"; fi\nexec %q \"$@\"\n", piBin, inst.fakepiPath)
	if err := os.WriteFile(mux, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	d := newSessionDaemon(t, inst, optHostChain("pi:acme/m"), optEnv("HOME="+home, "XDG_CONFIG_HOME="+filepath.Join(home, ".config")),
		func(x *v1Daemon) {
			x.extraArgs = []string{"--pi-bin", mux, "--operator-agent-dir", opDir, "--harness-root", filepath.Join(x.dataDir, "station")}
		},
		// the step's bash runs the real `pf` CLI: the built binary's dir
		// leads the daemon's PATH (optEnv takes whole NAME=value entries —
		// a name and a value as two args are two bogus entries and the
		// daemon's PATH never changes, which the verify container exposed:
		// the host's ambient /usr/bin/pf masked it).
		optEnv("PATH="+filepath.Dir(inst.pfPath)+":"+os.Getenv("PATH")),
	)
	d.extraEnv = append(d.extraEnv, "PF_STATION_PI="+mux)
	// Local model fixture for the isolated headless session directory.
	dir := filepath.Join(d.dataDir, "station", "step-agent")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "models.json"), blob, 0600); err != nil {
		t.Fatal(err)
	}
	wi := inst.newWI(t, "production subagent lifecycle proof", []map[string]any{w222Env("solo"), w222Env("second")}, nil)
	prepareSessionPlan(t, inst, wi)
	d.start()
	t.Cleanup(func() { killOrphans(wi) })

	// the foreign controls (spawned once the capsule exists, so the third
	// one can sit with its cwd inside it):
	//   1. the same WI under ANOTHER daemon — a hand-over in flight;
	//   2. another WI under THIS daemon — a live sibling ticket;
	//   3. no markers at all, cwd inside the capsule — an operator shell.
	ctl1 := exec.Command("sleep", "300")
	ctl1.Env = append(os.Environ(), "PF_WI_ID="+wi, "PF_DAEMON_ID=other-daemon")
	if err := ctl1.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ctl1.Process.Kill(); _ = ctl1.Wait() }()
	ctl2 := exec.Command("sleep", "300")
	ctl2.Env = append(os.Environ(), "PF_WI_ID=other-wi", "PF_DAEMON_ID="+d.machineID)
	if err := ctl2.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ctl2.Process.Kill(); _ = ctl2.Wait() }()

	out := d.pf(t, "submit", wi)
	if !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	waitUntil(t, 60*time.Second, "the job never started running", func() bool {
		for _, j := range d.status(t).Jobs {
			if j.WorkItemID == wi && j.Status == "running" {
				return true
			}
		}
		return false
	})
	capDir := filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
	t.Cleanup(func() {
		if t.Failed() {
			s, w := srv.calls()
			t.Logf("step calls %d worker calls %d guard %+v", s, w, supervisedLedger(t, capDir))
		}
	})
	ctl3 := exec.Command("sleep", "300")
	ctl3.Dir = capDir
	if err := ctl3.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ctl3.Process.Kill(); _ = ctl3.Wait() }()

	// the assertion window (r1#5): the first step's step-end sweep runs
	// before the successor dispatches; while the successor's slow turn is
	// mid-flight — the lane NOT yet wrapped, so the WI-end cleanup has not
	// run — the first step's escapee must already be gone. A residue that
	// only the wrap's cleanup would collect fails HERE.
	waitUntil(t, 3*time.Minute, "the successor step never started its slow turn", func() bool {
		for _, row := range supervisedEvents(t, d.workspace, "project_error") {
			t.Fatalf("project session: %v", row["detail"])
		}
		_, err := os.Stat(filepath.Join(capDir, "pf200-step2.running"))
		return err == nil
	})
	rawPid, err := os.ReadFile(filepath.Join(capDir, "pf200-grandchild.pid"))
	if err != nil {
		t.Fatalf("the worker never recorded its detached sleep: %v (daemon log tail below)\n%s", err, d.logTail())
	}
	grandchild, err := strconv.Atoi(strings.TrimSpace(string(rawPid)))
	if err != nil {
		t.Fatalf("bad grandchild pid %q", rawPid)
	}
	if lifecycleProcLive(grandchild) {
		t.Errorf("the first step's marked sleep (pid %d) outlived the step's own end", grandchild)
	}

	// the lane then wraps; after it, nothing carrying the work item's
	// markers may remain at all.
	inst.waitWIStatus(t, wi, "done", 4*time.Minute)
	d.settleClose(wi)

	// the chain really ran: the model service saw the step and its worker
	stepCalls, workerCalls := srv.calls()
	if stepCalls < 4 || workerCalls < 1 {
		t.Fatalf("the scripted chain did not run: step turns %d, worker turns %d (daemon log tail below)\n%s", stepCalls, workerCalls, d.logTail())
	}
	// zero residue, positively: no live process carries this WI's and
	// this daemon's markers (settle bounded for the kernel's reaping).
	var left []int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		left = lifecycleMarkedProcs(t, wi, d.machineID)
		if len(left) == 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if len(left) != 0 {
		t.Errorf("after a normal hand-off, processes carrying the work item's markers remain: %v", left)
	}

	// the foreign controls all survive
	for name, ctl := range map[string]*exec.Cmd{"same WI other daemon": ctl1, "other WI same daemon": ctl2, "unmarked in-capsule cwd": ctl3} {
		if !lifecycleProcLive(ctl.Process.Pid) {
			t.Errorf("the %s control must survive the sweep (pid %d)", name, ctl.Process.Pid)
		}
	}

	// The sidecar belongs to the first session, not the successor.
	ledger := supervisedLedger(t, capDir)
	if len(ledger) != 8 || ledger[1].Change.Step != "solo" || ledger[4].Change.Step != "second" || ledger[2].Change.Kind != "step.handed_off" || ledger[5].Change.Kind != "step.handed_off" || ledger[6].Change.Action != "accept" || ledger[7].Change.Action != "done" {
		t.Fatalf("unexpected step lifecycle: %+v", ledger)
	}
	metas, _ := filepath.Glob(filepath.Join(home, ".pi", "agent", "polyforge", "subagents", ledger[1].Change.Session, "*", "agent.json"))
	if len(metas) == 0 {
		t.Fatalf("no subagent sidecar recorded for solo (daemon log tail below)\n%s", d.logTail())
	}
}
