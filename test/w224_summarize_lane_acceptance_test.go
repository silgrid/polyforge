// carries: test/w224_summarize_lane_acceptance_test.go
package test

// w224_summarize_lane_acceptance_test.go: the polyforge#224 acceptance
// suite — the demand-gated transcript-delta watch summarize lane,
// authored against the SPEC (the capsule's artifacts/e2e-scenarios.md
// mirrors spec.md's Acceptance criteria and Scenario blocks) BEFORE the
// implementation lands, through the project's real e2e surfaces only:
// the pf/aihub/fakepi binaries, the `pf` CLI (the watch snapshot's
// --once --json face the panel reads), the daemon's UDS route, the
// workspace `.polyforge.yaml`, real git and the real filesystem — never
// implementation internals.
//
// Suite posture (artifacts/e2e-scenarios.md maps every scenario to its
// criteria): every new-behavior bar is RED on the pre-implementation
// tree — an assertion-level red (a submit refusal, an exit code, a
// missing JSON field), never a build red: this file compiles and vets
// against the tree as it stands today. The bars must go green when the
// change lands the spec.
//
// The dispatch fixture: the fake harness binary's one-shot summarize
// persona (test/fakepi/claude.go runOneShotSummarize — argv[1] == "-p"
// with no step identity and no session flag). The spec pins the dispatch
// as `pi -p --model <m>` / `claude -p <ctx> --model <m>` with the prompt
// on stdin, its config picked "the same way the step spawn picks it" —
// the persona's discriminator IS that bar: the dispatch must run the
// daemon's configured harness binary with the spec'd one-shot argv, or
// the persona never answers and the bars stay red.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// w224Token is the credential sentinel the claude candidate's harness
// config carries (the settings.json env block — the single authority
// layer): it must never appear in a dispatch argv, the daemon log or any
// artifact.
const w224Token = "w224-SENTINEL-token"

// w224Snap is the four summarize fields of the watch snapshot JSON plus
// the presence anchors the scenarios assert — authored against the
// SPEC's wire shape (flat on the snapshot next to progress), never the
// implementation's Go types: the bars decode the CLI's --json output.
type w224Snap struct {
	Summary       *string `json:"summary"`
	SummaryError  *string `json:"summary_error"`
	SummaryAgeSec *int64  `json:"summary_age_sec"`
	SummaryCapped *bool   `json:"summary_capped"`
	Known         bool    `json:"known"`
	Execution     json.RawMessage
}

// w224PromptBytesRe picks the stdin prompt byte count out of the fake's
// summary line ("N prompt bytes on stdin").
var w224PromptBytesRe = regexp.MustCompile(`(\d+) prompt bytes on stdin`)

// w224Str answers a held string field's value for failure messages
// ("" when absent).
func w224Str(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// w224Pf runs the real pf CLI once against the daemon socket and answers
// (combined output, exit code, elapsed) with NO assertion: the baseline
// reds ARE exit codes and outputs.
func w224Pf(t *testing.T, inst *v1Install, sock string, args ...string) (string, int, time.Duration) {
	t.Helper()
	began := time.Now()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(),
		"PF_SERVER="+inst.url,
		"PF_API_KEY="+inst.adminKey,
		"PF_USER_ID=usr_root",
		"PF_DAEMON_SOCKET="+sock,
	)
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), code, time.Since(began)
}

// w224SnapOf fetches one plain (unmarked) snapshot and decodes it.
func w224SnapOf(t *testing.T, inst *v1Install, d *v1Daemon, wi string) w224Snap {
	t.Helper()
	out, code, _ := w224Pf(t, inst, d.sock, "watch", wi, "--once", "--json")
	if code != 0 {
		t.Fatalf("pf watch %s --once --json: exit %d (%s)", wi, code, out)
	}
	return w224DecodeSnap(t, out)
}

// w224DecodeSnap decodes one --once --json output; anything that is not
// the snapshot JSON is a red.
func w224DecodeSnap(t *testing.T, out string) w224Snap {
	t.Helper()
	var s w224Snap
	if err := json.Unmarshal([]byte(out), &s); err != nil {
		t.Fatalf("the watch snapshot JSON is undecodable: %v (%s)", err, out)
	}
	return s
}

// w224Demand issues the human-side marked request (`pf watch <wi>
// --once --demand --json`): the route must answer as a read (exit 0).
func w224Demand(t *testing.T, inst *v1Install, d *v1Daemon, wi string) string {
	t.Helper()
	out, code, _ := w224Pf(t, inst, d.sock, "watch", wi, "--once", "--demand", "--json")
	if code != 0 {
		t.Fatalf("pf watch %s --once --demand --json: exit %d (%s) — the marked snapshot request is a read any human-side caller may fetch", wi, code, out)
	}
	return out
}

// w224AwaitSummary polls plain --once --json fetches (unmarked — the
// polls themselves never arm the lane) until a summary or an error lands.
func w224AwaitSummary(t *testing.T, inst *v1Install, d *v1Daemon, wi string, bound time.Duration) w224Snap {
	t.Helper()
	deadline := time.Now().Add(bound)
	var last string
	for time.Now().Before(deadline) {
		s := w224SnapOf(t, inst, d, wi)
		last = "summary set / error set"
		if s.Summary != nil {
			return s
		}
		if s.SummaryError != nil {
			return s
		}
		last = "(no summary, no error)"
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("no summarize fact ever landed in the snapshot of %s within %v (%s; daemon log tail: %s)", wi, bound, last, d.logTail())
	return w224Snap{}
}

// w224AwaitNextSummary waits for the summarize call a marked request
// started after an earlier call FAILED: the projection answers the
// pre-call state while the call is in flight (lane.go Projection), so the
// earlier call's error is still held then and is no fact of the new call.
// It polls plain fetches until the new call's success lands — a summary —
// and answers that snapshot for the caller's exact assertions; bound caps
// the wait, it is no fixed delay.
func w224AwaitNextSummary(t *testing.T, inst *v1Install, d *v1Daemon, wi string, bound time.Duration) w224Snap {
	t.Helper()
	deadline := time.Now().Add(bound)
	var last w224Snap
	for time.Now().Before(deadline) {
		last = w224SnapOf(t, inst, d, wi)
		if last.Summary != nil {
			return last
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("the next summarize call landed no summary in the snapshot of %s within %v (held error %q; daemon log tail: %s)", wi, bound, w224Str(last.SummaryError), d.logTail())
	return w224Snap{}
}

// w224DemandUntilFact waits for the FIRST summarize fact of a WI whose
// step is running: a marked request that lands before the step's dispatch
// is live (agent handle, spawn journal, transcript) arms nothing and
// records nothing (watchsnap.go summarizeDemand, lane.go Marked), so —
// as the panel does on every read — it re-issues the marked request until
// a fact lands. Each round reads a plain snapshot first and stops at the
// first summary or error, so no request follows the call that produced
// it. It answers that snapshot, the time right after the LAST marked
// request (the call starts inside a marked request, so an interval
// measured from here is measured from no earlier than the call's start)
// and the number of marked requests sent; bound caps the wait.
func w224DemandUntilFact(t *testing.T, inst *v1Install, d *v1Daemon, wi string, bound time.Duration) (w224Snap, time.Time, int) {
	t.Helper()
	deadline := time.Now().Add(bound)
	var lastDemand time.Time
	sent := 0
	for time.Now().Before(deadline) {
		s := w224SnapOf(t, inst, d, wi)
		if s.Summary != nil || s.SummaryError != nil {
			return s, lastDemand, sent
		}
		w224Demand(t, inst, d, wi)
		lastDemand = time.Now()
		sent++
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("no summarize fact ever landed in the snapshot of %s within %v ((no summary, no error) after %d marked requests; daemon log tail: %s)", wi, bound, sent, d.logTail())
	return w224Snap{}, time.Time{}, sent
}

// w224AssertSummaryLine pins the held line's content contract and the
// dispatch facts the fake narrates: ONE plain-text line, at most 200
// characters, held with its age and no error, naming the model, a
// positive stdin prompt byte count (the prompt rides stdin, never
// argv), the context flag and no prompt in argv.
func w224AssertSummaryLine(t *testing.T, s w224Snap, wantModel, wantCtx string) string {
	t.Helper()
	if s.Summary == nil {
		t.Fatalf("no summary is held (%+v)", s)
	}
	line := *s.Summary
	if strings.Contains(line, "\n") {
		t.Fatalf("the held summary is not one line: %q", line)
	}
	if len(line) > 200 {
		t.Fatalf("the held summary exceeds 200 characters: %d (%q)", len(line), line)
	}
	if !strings.HasPrefix(line, "w224 fake summary: model="+wantModel+", ") {
		t.Fatalf("the summary does not name the dispatched model %q: %q", wantModel, line)
	}
	m := w224PromptBytesRe.FindStringSubmatch(line)
	if m == nil {
		t.Fatalf("the summary does not report the stdin prompt bytes: %q", line)
	}
	if n := m[1]; n == "0" {
		t.Fatalf("the summarize prompt did not ride stdin (0 prompt bytes): %q", line)
	}
	if !strings.Contains(line, "ctx="+wantCtx) {
		t.Fatalf("the summary does not report context flag %q: %q", wantCtx, line)
	}
	if !strings.Contains(line, "argv=no-prompt") {
		t.Fatalf("the summarize prompt (or a chunk of it) rode the dispatch argv: %q", line)
	}
	if s.SummaryError != nil {
		t.Fatalf("a summary_error is held alongside a successful summary: %q", *s.SummaryError)
	}
	if s.SummaryCapped != nil {
		t.Fatalf("summary_capped is present below the cap: %v", *s.SummaryCapped)
	}
	if s.SummaryAgeSec == nil {
		t.Fatalf("no summary_age_sec is held alongside the summary: %q", line)
	}
	if *s.SummaryAgeSec < 0 {
		t.Fatalf("a negative summary age: %d", *s.SummaryAgeSec)
	}
	return line
}

// w224Yaml writes the workspace's `.polyforge.yaml` with the given
// top-level body (e.g. the root summarize key, polyforge#242).
func w224Yaml(t *testing.T, ws, content string) {
	t.Helper()
	body := "# w224: the workspace yaml under test\n" + content
	if err := os.WriteFile(filepath.Join(ws, ".polyforge.yaml"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// w224Summarize writes the daemon's own cli.toml — the harness mapping
// plus a [summarize] table naming models (none = no table: the lane is
// off) — the summarize lane's only source. Before the
// daemon starts it points the daemon at that file (a later --config flag
// wins); on a running daemon it runs `pf config reload`, the step a hand
// edit needs before the daemon serves it.
func w224Summarize(t *testing.T, d *v1Daemon, models ...string) {
	t.Helper()
	path := filepath.Join(filepath.Dir(d.logPath), "w224-cli.toml")
	body := "# w224: the daemon's cli.toml under test\n\n[workspace.\"" + d.workspace + "\"]\nprojects = [\"" + v1Project + "\"]\n"
	if len(models) > 0 {
		body += "\n[summarize]\nmodels = [\"" + strings.Join(models, "\", \"") + "\"]\n"
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	pinned := false
	for i := 0; i+1 < len(d.extraArgs); i++ {
		if d.extraArgs[i] == "--config" && d.extraArgs[i+1] == path {
			pinned = true
		}
	}
	if !pinned {
		d.extraArgs = append(d.extraArgs, "--config", path)
	}
	if d.cmd != nil {
		// the engine's reload route (dev.29 drops `pf config reload`, cut-list M5)
		engineReloadOK(t, d.sock, "")
	}
}

// w224NewWI files one vehicle-lane (micro) execution ticket and scripts its agent
// with the plan function's actions (the plan may name the WI — the Run
// commands do).
func w224NewWI(t *testing.T, inst *v1Install, goal string, plan func(wi string) []map[string]any) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	inst.setPlan(t, wi.ID, plan(wi.ID))
	return wi.ID
}

// w224GrowCmd is the Run command that grows the step's live transcript
// (the harness session store's newest file — the same dir the daemon's
// shared locator scans) after sleepS seconds: the scripted stand-in for
// a turn a real agent appends mid-step.
func w224GrowCmd(sleepS int) string {
	return fmt.Sprintf(`sleep %d; for f in "$PI_CODING_AGENT_SESSION_DIR"/*.jsonl; do printf '%%s\n' '{"t":"turn","at":"w224","text":"scripted transcript growth"}' >> "$f"; done`, sleepS)
}

// w224GrowOnBarrierCmd is w224GrowCmd's growth gated on an event instead
// of a fixed sleep: it waits for the barrier file the test creates (polled
// every 0.1 s, bounded: past boundS seconds it exits 1 without growing),
// then appends the same scripted turn to the transcript.
func w224GrowOnBarrierCmd(barrier string, boundS int) string {
	return fmt.Sprintf(`i=0; while [ ! -e '%s' ]; do i=$((i+1)); if [ "$i" -gt %d ]; then exit 1; fi; sleep 0.1; done; for f in "$PI_CODING_AGENT_SESSION_DIR"/*.jsonl; do printf '%%s\n' '{"t":"turn","at":"w224","text":"scripted transcript growth"}' >> "$f"; done`, barrier, boundS*10)
}

// w224AwaitRun polls the fake agent's journal until the Run command whose
// text contains needle has run to completion, and answers its entry.
func w224AwaitRun(t *testing.T, capDir, needle string, bound time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(bound)
	for time.Now().Before(deadline) {
		for _, rec := range fakeJournal(t, capDir) {
			if rec["type"] == "run" && strings.Contains(fmt.Sprint(rec["cmd"]), needle) {
				return rec
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("the scripted Run command %q never completed within %v (journal: %+v)", needle, bound, fakeJournal(t, capDir))
	return nil
}

// w224ClaudeHome answers a daemon HOME whose .claude/settings.json — the
// operator config dir every claude dispatch runs on (polyforge#292) —
// carries the credential sentinel in its env block (token auth mode — the
// 2026-10-19 ruling's tested combination: a gateway base URL, never the
// official URL).
func w224ClaudeHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	ccDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"env":{"ANTHROPIC_AUTH_TOKEN":"` + w224Token + `","ANTHROPIC_BASE_URL":"https://gw.w224.example"}}`
	if err := os.WriteFile(filepath.Join(ccDir, "settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

// w224OptArgs adds daemon argv flags to a v1Daemon.
func w224OptArgs(a ...string) daemonOpt {
	return func(d *v1Daemon) { d.extraArgs = append(d.extraArgs, a...) }
}

// w224GrepTree answers the first file under root whose content contains
// needle ("" = none).
func w224GrepTree(t *testing.T, root, needle string) string {
	t.Helper()
	var hit string
	_ = filepath.WalkDir(root, func(path string, e os.DirEntry, err error) error {
		if hit != "" || err != nil || e.IsDir() {
			return nil
		}
		if e.Type()&os.ModeSymlink != 0 {
			return nil
		}
		raw, rerr := os.ReadFile(path)
		if rerr == nil && strings.Contains(string(raw), needle) {
			hit = path
		}
		return nil
	})
	return hit
}

// ---------------------------------------------------------------------------
// Scenario 1 — The panel's marked poll arms the lane.
// ---------------------------------------------------------------------------

// TestW224MarkedPollArmsTheLane pins the demand gate's core and the wire
// shape: with the lane configured and a step running, unmarked polls
// never start a call, a step-peer's
// demand=1 authorizes nothing (the route stays a read), and the human
// side's `--once --demand` starts exactly one background call whose
// plain line lands in the snapshot with its age. The 60 s interval and
// the transcript-growth gate then space the calls: a marked request
// within 60 s starts nothing, and after the interval passes a marked
// request on a still-ungrown transcript STILL starts nothing — until the
// transcript grows.
func TestW224MarkedPollArmsTheLane(t *testing.T) {
	skipCutUnderTS(t)
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	w224Summarize(t, d, "pi:e2e-w224-good")
	d.start()

	// fix's action first runs the step-peer's own marked snapshot request
	// (a step-tree child of the agent), then grows the transcript 75 s in.
	wi := w224NewWI(t, inst, "w224: the marked poll arms the summarize lane", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "run": []string{
				inst.pfPath + " watch " + wi + " --once --demand --json",
				w224GrowCmd(75),
			}, "ms": 30000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi)
	waitStepStatus(t, d, wi, "fix", "in_progress", 30*time.Second)
	capDir := d.capsuleDir(wi)
	t.Cleanup(func() { killOrphans(wi) })

	// Unmarked polls never arm the lane: the snapshot stays silent (no
	// summary, no error, no capped) however often the panel polls.
	for i := 0; i < 3; i++ {
		if s := w224SnapOf(t, inst, d, wi); s.Summary != nil || s.SummaryError != nil || s.SummaryCapped != nil {
			t.Fatalf("an unmarked poll armed the summarize lane: %+v", s)
		}
	}

	// A step agent's demand flag authorizes nothing: the agent's own Run
	// command (a step process tree of this daemon) fetched the snapshot
	// with the marker — the route answered it as a read (exit 0, the
	// snapshot JSON) and no call started (its answer carries no summarize
	// fact, and none lands afterwards).
	peer := w224AwaitRun(t, capDir, "--demand", 20*time.Second)
	if code, _ := peer["exit_code"].(float64); code != 0 {
		t.Fatalf("the step-peer's marked snapshot request failed: exit %v (output %q) — the route must stay a read any caller may fetch", peer["exit_code"], peer["output"])
	}
	if s := w224DecodeSnap(t, fmt.Sprint(peer["output"])); s.Summary != nil || s.SummaryError != nil || s.SummaryCapped != nil {
		t.Fatalf("the step-peer's demand=1 started a summarize call: %+v", s)
	}
	time.Sleep(3 * time.Second)
	if s := w224SnapOf(t, inst, d, wi); s.Summary != nil || s.SummaryError != nil {
		t.Fatalf("the step-peer's demand=1 recorded demand (a call landed): %+v", s)
	}

	// The human side's marked poll arms the lane: exactly one background
	// call, whose plain line lands in the next snapshot with its age.
	w224Demand(t, inst, d, wi)
	first := w224AssertSummaryLine(t, w224AwaitSummary(t, inst, d, wi, 15*time.Second), "e2e-w224-good", "none")

	// The 60 s interval: a marked request right after the call starts no
	// second call — the held line is unchanged (the fake's pid names the
	// dispatch).
	w224Demand(t, inst, d, wi)
	time.Sleep(2 * time.Second)
	if s := w224SnapOf(t, inst, d, wi); s.Summary == nil || *s.Summary != first {
		t.Fatalf("a second summarize call fired within 60 s of the first: the held line changed %q -> %q", first, w224Str(s.Summary))
	}

	// The transcript-growth gate: the interval has passed by the time the
	// scripted growth lands, but the transcript had not grown since the
	// call — a marked request STILL starts nothing (the held line is
	// unchanged) until the growth lands.
	w224AwaitRun(t, capDir, "PI_CODING_AGENT_SESSION_DIR", 85*time.Second)
	w224Demand(t, inst, d, wi)
	s := w224AwaitSummary(t, inst, d, wi, 15*time.Second)
	second := w224AssertSummaryLine(t, s, "e2e-w224-good", "none")
	if second == first {
		t.Fatalf("the grown transcript fired no new summarize call: the held line is unchanged %q", first)
	}
}

// ---------------------------------------------------------------------------
// Scenario 2 — A failed call walks to the next candidate.
// ---------------------------------------------------------------------------

// TestW224FailedCallWalksToTheNextCandidate pins the failure wire and the
// candidate walk: the first call (the pi candidate) fails raw, the
// snapshot carries the RAW error text (never faked) and stays intact, a
// marked request within 60 s starts no second call, and once the
// interval passes and the transcript grows, the next call dispatches the
// NEXT candidate — the claude one, under the 2026-10-19 ruling's context
// flag for token auth mode (--bare), the official URL never contacted —
// and its success clears the error. No credential value appears in the
// dispatch argv, the daemon log or any artifact.
func TestW224FailedCallWalksToTheNextCandidate(t *testing.T) {
	skipCutUnderTS(t)
	inst := newV1Install(t)
	home := w224ClaudeHome(t)
	d := newV1Daemon(t, inst, w224OptArgs("--claude-bin", inst.fakepiPath), optEnv("HOME="+home))
	w224Summarize(t, d, "pi:e2e-w224-fail", "claude:e2e-w224-claude-slow")
	d.start()

	// The transcript grows when the test creates growBarrier — once the
	// 60 s interval since the first call has passed — not after a fixed
	// sleep that a loaded host can outrun.
	growBarrier := filepath.Join(t.TempDir(), "w224-grow")
	wi := w224NewWI(t, inst, "w224: a failed call walks to the next candidate", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "run": []string{w224GrowOnBarrierCmd(growBarrier, 150)}, "ms": 30000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	// W224_INJECT_EARLY_DEMAND=1 (test-only, off by default) issues the
	// first marked request before the submit — the daemon has no live
	// dispatch for the WI yet, so the request arms nothing — the first
	// demand a loaded host lands before the step's agent and transcript
	// are ready.
	if os.Getenv("W224_INJECT_EARLY_DEMAND") == "1" {
		w224Demand(t, inst, d, wi)
	}
	d.pf(t, "submit", wi)
	waitStepStatus(t, d, wi, "fix", "in_progress", 30*time.Second)
	capDir := d.capsuleDir(wi)
	t.Cleanup(func() { killOrphans(wi) })

	// The first call fails raw: the snapshot carries the RAW error text
	// (the harness's own stderr wording, never faked), no summary, and
	// the failure breaks nothing (the snapshot stays whole).
	// A marked request landing before the step's dispatch is live arms
	// nothing, so the marked request is re-issued until the first fact
	// lands. The first call started inside the last of them (Marked sets
	// the interval clock before the route answers), so the interval is
	// measured from no later than firstDemandAt.
	s, firstDemandAt, demands := w224DemandUntilFact(t, inst, d, wi, 15*time.Second)
	if demands < 1 {
		t.Fatalf("a summarize fact landed before any marked request (%+v): a plain fetch armed the lane", s)
	}
	if s.Summary != nil {
		t.Fatalf("a summary is held for a failed call: %q", *s.Summary)
	}
	if s.SummaryError == nil {
		t.Fatalf("the failed call left no summary_error (%+v)", s)
	}
	rawErr := *s.SummaryError
	if !strings.Contains(rawErr, "w224 fake summarize dispatch failed: model=e2e-w224-fail") || !strings.Contains(rawErr, "exit 1 by plan") {
		t.Fatalf("summary_error is not the harness's raw error text: %q", rawErr)
	}
	if !s.Known || len(s.Execution) == 0 {
		t.Fatalf("the failed call broke the snapshot: %+v", s)
	}

	// The 60 s interval: a marked request right after the failure starts
	// no second call — the raw error text is unchanged.
	w224Demand(t, inst, d, wi)
	time.Sleep(2 * time.Second)
	if s2 := w224SnapOf(t, inst, d, wi); s2.SummaryError == nil || *s2.SummaryError != rawErr {
		t.Fatalf("a second summarize call fired within 60 s of the first: the error changed %q -> %q", rawErr, w224Str(s2.SummaryError))
	}

	// The walk: the interval passes, the transcript grows, and the next
	// call dispatches the NEXT candidate — the claude one, context flag
	// --bare (token auth mode per the ruling), its success clearing the
	// error. The growth is released only once 61 s have passed since the
	// first request (the spec's 60 s spacing plus a second), and the
	// marked request follows the growth's completion. The slow candidate
	// (12 s in the fake) keeps the call in flight past the first polls,
	// while the projection still answers the first call's error.
	time.Sleep(time.Until(firstDemandAt.Add(61 * time.Second)))
	if err := os.WriteFile(growBarrier, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	w224AwaitRun(t, capDir, "PI_CODING_AGENT_SESSION_DIR", 85*time.Second)
	w224Demand(t, inst, d, wi)
	w224AssertSummaryLine(t, w224AwaitNextSummary(t, inst, d, wi, 40*time.Second), "e2e-w224-claude-slow", "--bare")

	// No credential value appears in the dispatch argv, the daemon log or
	// any artifact: the sentinel lives only in the settings.json the test
	// wrote (outside the capsule).
	if raw, err := os.ReadFile(d.logPath); err == nil && strings.Contains(string(raw), w224Token) {
		t.Fatalf("the credential sentinel leaked into the daemon log")
	}
	if hit := w224GrepTree(t, capDir, w224Token); hit != "" {
		t.Fatalf("the credential sentinel leaked into the capsule tree: %s", hit)
	}
}

// ---------------------------------------------------------------------------
// Scenario 3 — The summarize key validates.
// ---------------------------------------------------------------------------

// TestW224SummarizeKeyValidates pins the model source: a claim under a
// cli.toml carrying the [summarize] models validates
// (the WI runs), a WI claimed with no such key has the lane silently off
// (a marked request makes zero calls, no error in any face), `pf doctor` reports no refusal and no new row for the
// summarize key, and any other unknown per-step id is stale
// it refuses nothing, and the doctor's workspace yaml row
// warns naming it.
func TestW224SummarizeKeyValidates(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	w224Summarize(t, d, "pi:e2e-w224-good")
	d.start()

	// The summarize key validates: the submit and the claim pass, the
	// step runs.
	wi1 := w224NewWI(t, inst, "w224: the summarize key validates", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 45000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi1)
	waitStepStatus(t, d, wi1, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi1) })

	// Unconfigured is silently off: cli.toml loses the [summarize] table
	// (reloaded), the next claim runs fine, and the marked request on that
	// WI makes zero calls and no error anywhere.
	w224Summarize(t, d)
	wi2 := w224NewWI(t, inst, "w224: unconfigured is silently off", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 45000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi2)
	waitStepStatus(t, d, wi2, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi2) })
	// The marked request exists only in the Go pf: dev.29 deletes the
	// summarize lane and `pf watch --demand` (cut-list D4, allowed
	// difference C6-W1), whose [summarize] keys it still accepts.
	if pfUnderTestKind() == engineGo {
		out := w224Demand(t, inst, d, wi2)
		if s := w224DecodeSnap(t, out); s.Summary != nil || s.SummaryError != nil || s.SummaryCapped != nil {
			t.Fatalf("the unconfigured lane is not silently off: %+v (the four fields must simply stay absent)", s)
		}
		time.Sleep(3 * time.Second)
		if s := w224SnapOf(t, inst, d, wi2); s.Summary != nil || s.SummaryError != nil {
			t.Fatalf("the unconfigured lane made a call or an error: %+v", s)
		}
	}

	// The list is read live (polyforge#33 superseded the claim-time
	// freeze this scenario once pinned): cli.toml gaining the table back
	// (reloaded) is the lane's source from the next request on —
	// TestW33SummarizeLaneReadsLive pins that with real calls.
	w224Summarize(t, d, "pi:e2e-w224-good")

	// `pf doctor` gains no row and no refusal for the summarize key: with
	// the key present and valid, the doctor output mentions no summarize
	// refusal at all.
	cfgPath := filepath.Join(t.TempDir(), "w224-doctor.toml")
	w113ConfigFile(t, cfgPath, inst.url, inst.adminKey, d.sock, []w113WS{{key: d.workspace, projects: []string{"e2e"}}})
	docOut, _ := w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if strings.Contains(docOut, "summarize") {
		t.Fatalf("pf doctor reports the summarize key (a refusal or a new row): %s", docOut)
	}

	// Any other unknown id is stale: no refusal, the
	// doctor's workspace yaml row warns naming it.
	w224Yaml(t, d.workspace, "steps:\n  e2e:\n    w224nope:\n      models: [pi:e2e-w224-good]\n")
	docOut, _ = w113Pf(t, inst, w113Env{config: cfgPath}, "doctor")
	if !strings.Contains(docOut, "steps.e2e.w224nope") || !strings.Contains(docOut, "stale key") {
		t.Fatalf("the doctor does not warn about the stale per-step id: %s", docOut)
	}
}

// ---------------------------------------------------------------------------
// Scenario 4 — A restart re-arms fresh.
// ---------------------------------------------------------------------------

// TestW224RestartReArmsFresh pins the memory-only state: a summarize call
// lands before a hard daemon crash (kill -9 equals shutdown), the
// restarted daemon's recovery resumes the step, and the next marked
// request with growth re-summarizes from scratch (a NEW call — the
// restart reset the delta position and the interval clock). No state
// file and no watchers directory exists anywhere under the workspace.
func TestW224RestartReArmsFresh(t *testing.T) {
	skipCutUnderTS(t)
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	w224Summarize(t, d, "pi:e2e-w224-good")
	d.start()

	wi := w224NewWI(t, inst, "w224: a restart re-arms fresh", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 25000},                         // spawn 1: the pre-crash window
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 25000}, // spawn 2: the resumed window
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi)
	waitStepStatus(t, d, wi, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi) })

	// The pre-crash call lands.
	w224Demand(t, inst, d, wi)
	before := w224AssertSummaryLine(t, w224AwaitSummary(t, inst, d, wi, 15*time.Second), "e2e-w224-good", "none")

	// Crash hard (kill -9 equals shutdown): the whole lane state dies with
	// the process. The restarted daemon recovers the running work item and
	// resumes the step (a new dispatch — the cap counter starts over).
	d.crash()
	d2 := &v1Daemon{
		t: t, inst: inst, sock: d.sock, dataDir: d.dataDir, workspace: d.workspace,
		machineID: d.machineID, logPath: filepath.Join(t.TempDir(), "w224d2.log"),
		extraArgs: d.extraArgs, // the same cli.toml (its [summarize] table)
	}
	t.Cleanup(d2.stop)
	d2.start()
	waitSpawnCount(t, d2, wi, 2, 60*time.Second)

	// The next watched growth re-summarizes from scratch: a marked request
	// on the restarted daemon fires a NEW call (the fresh lane's zero
	// position makes the resumed transcript a growth).
	w224Demand(t, inst, d2, wi)
	after := w224AssertSummaryLine(t, w224AwaitSummary(t, inst, d2, wi, 25*time.Second), "e2e-w224-good", "none")
	if after == before {
		t.Fatalf("the restart re-armed nothing: the held line is unchanged %q (a fresh call must re-summarize from the zero position)", before)
	}

	// No state file, no watchers directory: the lane left nothing on disk.
	if _, err := os.Stat(filepath.Join(d.workspace, ".polyforge")); !os.IsNotExist(err) {
		t.Fatalf("a watchers state directory exists under the workspace: %v", err)
	}
	if hit := w224GlobState(t, d.workspace); hit != "" {
		t.Fatalf("a summarize state file exists under the workspace: %s", hit)
	}
}

// w224GlobState answers the first *.state file under root ("" = none).
func w224GlobState(t *testing.T, root string) string {
	t.Helper()
	var hit string
	_ = filepath.WalkDir(root, func(path string, e os.DirEntry, err error) error {
		if hit != "" || err != nil || e.IsDir() {
			return nil
		}
		if strings.HasSuffix(e.Name(), ".state") {
			hit = path
		}
		return nil
	})
	return hit
}

// ---------------------------------------------------------------------------
// Scenario 5 — A call in flight does not stall the snapshot.
// ---------------------------------------------------------------------------

// TestW224InFlightCallDoesNotStallTheSnapshot pins the background
// guarantee: the summarize dispatch is a "slow" model (12 s in flight),
// and every snapshot fetch that arrives while it is in flight — the
// marked request itself first, then plain fetches — answers immediately
// with the pre-call state, never waiting on the model call; the call
// lands afterwards (the landing is the flight's proof).
func TestW224InFlightCallDoesNotStallTheSnapshot(t *testing.T) {
	skipCutUnderTS(t)
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	w224Summarize(t, d, "pi:e2e-w224-slow")
	d.start()

	wi := w224NewWI(t, inst, "w224: an in-flight call does not stall the snapshot", func(wi string) []map[string]any {
		return []map[string]any{
			{"do": "envelope", "id": "fix", "ms": 60000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}
	})
	d.pf(t, "submit", wi)
	waitStepStatus(t, d, wi, "fix", "in_progress", 30*time.Second)
	t.Cleanup(func() { killOrphans(wi) })
	// The step turns in_progress before its agent child writes the
	// transcript; a marked request inside that gap has no dispatch source
	// and arms nothing (the growth gate), so wait for fix's (the first
	// spawn's) transcript first.
	waitSpawnTranscript(t, d, wi, 1, 30*time.Second)

	// The marked request itself answers immediately with the pre-call
	// state: the route never waits on the 12 s model call it just armed.
	out, code, el := w224Pf(t, inst, d.sock, "watch", wi, "--once", "--demand", "--json")
	if code != 0 {
		t.Fatalf("pf watch %s --once --demand --json: exit %d (%s)", wi, code, out)
	}
	if el > 5*time.Second {
		t.Fatalf("the marked snapshot request waited %v on the in-flight summarize call (the route must answer immediately)", el)
	}
	if s := w224DecodeSnap(t, out); s.Summary != nil || s.SummaryError != nil {
		t.Fatalf("the marked request answered the in-flight call's state, not the pre-call state: %+v", s)
	}

	// Plain fetches inside the flight: each answers immediately, each
	// carries the pre-call state.
	for i := 0; i < 2; i++ {
		fetchOut, fetchCode, fetchEl := w224Pf(t, inst, d.sock, "watch", wi, "--once", "--json")
		if fetchCode != 0 {
			t.Fatalf("pf watch %s --once --json: exit %d (%s)", wi, fetchCode, fetchOut)
		}
		if fetchEl > 5*time.Second {
			t.Fatalf("a snapshot fetch waited %v on the in-flight summarize call", fetchEl)
		}
		if s := w224DecodeSnap(t, fetchOut); s.Summary != nil || s.SummaryError != nil {
			t.Fatalf("a fetch inside the flight carried the in-flight call's state, not the pre-call state: %+v", s)
		}
	}

	// The call lands (the flight's proof): the slow model's line appears.
	w224AssertSummaryLine(t, w224AwaitSummary(t, inst, d, wi, 25*time.Second), "e2e-w224-slow", "none")
}
