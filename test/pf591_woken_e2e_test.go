package test

// carries: packages/execution/src/tools/start.ts, packages/execution/src/guard/members.ts, packages/execution/src/station/connect.ts, packages/execution/src/station/projects.ts, packages/messaging/src/mailbox/*, apps/station/src/services.ts, test/fakepi/*

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func wokenLane(t *testing.T, inst *v1Install) {
	t.Helper()
	inst.strippedWF = copyWorkflowsTrees(t, nil, filepath.Join(inst.root, "workflows"))
	lane := filepath.Join(inst.strippedWF, vehicleLane)
	if err := os.RemoveAll(lane); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(lane, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"alpha.md": "# Alpha：写实现\n",
		"beta.md":  "# Beta：独立检查\n",
		"LANE.md": `---
format: 1
lane: vehicle
summary: Woken steps exchange mail while the run continues.
max_rework: 2
steps:
  - id: alpha
    run: session
    brief: alpha.md
  - id: beta
    run: session
    brief: beta.md
    back: [alpha]
---
# vehicle

## 目标
完成两步会话并交接。

## 正常路径
alpha → beta。

## 步骤
alpha 做实现并交接；beta 独立核对并交接。

## 何时问人
有歧义时停票问人。

## 硬底线
只在当前轮次交接。

## 返工与停票
beta 失败退回 alpha，超过两次停票。
`,
	} {
		if err := os.WriteFile(filepath.Join(lane, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// Shell helpers of the scripted steps: write to a member's fixed address, wait for a letter in one's own box.
const wokenShell = `mail() { to=$(sed -n 's/.*"'$1'":"\([^"]*\)".*/\1/p' "$MEMBERS"); pf msg send --to "agent:$to@localhost" --text "$2" --about-wi "$PF_WI_ID"; }
got() { for i in $(seq 1 600); do pf --json msg inbox --agent | grep -q "$1" && return; sleep 0.1; done; return 1; }
hang() { touch "artifacts/$1"; while true; do sleep 1; done; }
commit() { cd repos/demo-src && echo "$1" >> work.txt && git add -A && git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m "$1"; }
`

// wokenPlan scripts each step's processes in order, one command list per process.
func wokenPlan(t *testing.T, d *v1Daemon, wi string, alpha, beta [][]string) {
	t.Helper()
	turns := func(id string, runs [][]string) (out []map[string]any) {
		for _, run := range runs {
			cmds := make([]string, len(run))
			for i, cmd := range run {
				cmds[i] = "MEMBERS=" + wokenMembersFile(d, wi) + "\n" + wokenShell + cmd
			}
			out = append(out, map[string]any{"do": "envelope", "id": id, "outcome": "completed", "run": cmds})
		}
		return out
	}
	writePlanExtra(t, d.inst, wi, nil, nil, map[string]any{
		"session_turn": true, "project_steps": []string{"alpha", "beta"},
		"by_step": map[string]any{"alpha": turns("alpha", alpha), "beta": turns("beta", beta)},
	})
}

type wokenMembers struct {
	Agents map[string]string
	Woken  map[string]struct {
		Session string
		Live    bool
	}
}

func wokenMembersFile(d *v1Daemon, wi string) string {
	return filepath.Join(filepath.Dir(lifecycleDir(d, wi)), ".members", wi+".json")
}

func readWokenMembers(t *testing.T, d *v1Daemon, wi string) (out wokenMembers) {
	t.Helper()
	raw, err := os.ReadFile(wokenMembersFile(d, wi))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func wokenArtifact(dir, name string) bool {
	_, err := os.Stat(filepath.Join(dir, "artifacts", name))
	return err == nil
}

// wokenReads counts how often a session received a letter, from its station history.
func wokenReads(t *testing.T, d *v1Daemon, session, text string) (n int) {
	t.Helper()
	for _, row := range relayHistoryEchoes(t, filepath.Join(d.dataDir, "station", "sessions", session, "history.jsonl")) {
		if row.Message.Role == "user" && len(row.Message.Content) == 1 && strings.Contains(row.Message.Content[0].Text, text) {
			n++
		}
	}
	return n
}

// TestStepsExchangeMailWhileOneRuns: two session steps run at the same time and
// exchange ordinary mail; the later dispatch promotes the woken step's session
// instead of opening a second one, and its completion record carries the final repository head.
func TestStepsExchangeMailWhileOneRuns(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	wokenLane(t, inst)
	wi := inst.newWI(t, "steps exchange mail while one runs", nil, nil)
	d := newSessionDaemon(t, inst)
	wokenPlan(t, d, wi,
		[][]string{{`commit alpha && mail beta ALPHA_TO_BETA`, `got BETA_TO_ALPHA`}},
		[][]string{{
			`got ALPHA_TO_BETA && mail alpha BETA_TO_ALPHA`,
			`for i in $(seq 1 600); do pf --json agent self | grep -Eq '"round": *[1-9]' && break; sleep 0.1; done; pf --json agent self | grep -Eq '"round": *[1-9]' && commit beta`,
		}})
	d.start()
	d.pf(t, "run", "start", wi)
	dir := lifecycleDir(d, wi)

	type handoff struct {
		Step, Status, Session string
		Heads                 map[string]struct{ Head string }
	}
	handoffs := func() []handoff { return committedRows[handoff](t, filepath.Join(dir, "handoffs.jsonl")) }
	var woken string
	waitUntil(t, 60*time.Second, "beta woke while alpha was running", func() bool {
		beta := readWokenMembers(t, d, wi).Woken["beta"]
		woken = beta.Session
		return beta.Live && len(handoffs()) == 0
	})
	waitUntil(t, 120*time.Second, "both steps handed off", func() bool { return len(handoffs()) == 2 })

	alpha, beta := handoffs()[0], handoffs()[1]
	if alpha.Step != "alpha" || beta.Step != "beta" || beta.Status != "done" || beta.Session != woken {
		t.Fatalf("beta must hand off from its woken session %s: %+v", woken, handoffs())
	}
	if starts := boundaryStarts(t, dir, "beta"); len(starts) != 1 || starts[0].Session != woken {
		t.Fatalf("beta must be promoted once: %+v", starts)
	}
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "run" && row["exit_code"] != float64(0) {
			t.Fatalf("a scripted command failed: %v", row)
		}
	}
	if wokenReads(t, d, beta.Session, "ALPHA_TO_BETA") != 1 || wokenReads(t, d, alpha.Session, "BETA_TO_ALPHA") != 1 {
		t.Fatal("each letter must reach its step once")
	}
	head := strings.TrimSpace(gitRun(t, filepath.Join(dir, "repos", "demo-src"), "rev-parse", "HEAD"))
	if beta.Heads["demo-src"].Head != head || alpha.Heads["demo-src"].Head == head {
		t.Fatalf("handoff heads %+v / %+v, final repo head %s", alpha.Heads, beta.Heads, head)
	}
}

// TestWokenStepsSurviveKill9: SIGKILL interrupts two tickets whose beta was woken by
// mail; only the first has a letter its beta has not received. Each ticket butler hears
// of its own interrupted member once, that letter alone wakes a step, in the session it
// had, and the current step waits for --resume.
func TestWokenStepsSurviveKill9(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wokenLane(t, inst)
	wis := []string{
		inst.newWI(t, "kill -9 with a pending letter", nil, nil),
		inst.newWI(t, "kill -9 with every letter received", nil, nil),
	}
	pending, quiet := wis[0], wis[1]
	d := newSessionDaemon(t, inst)
	for _, wi := range wis {
		second := `true`
		if wi == pending {
			second = `mail beta LETTER_TWO`
		}
		wokenPlan(t, d, wi,
			[][]string{
				{`mail beta LETTER_ONE; until [ -f artifacts/beta-busy ]; do sleep 0.1; done; ` + second + ` && hang alpha-ready`},
				{`hang alpha-resumed`},
			},
			[][]string{
				// The letter reaches the model when this command ends its turn; the next command never ends one.
				{`until grep '"type":"message_queued"' logs/fakepi.jsonl | grep -q LETTER_ONE; do sleep 0.1; done`, `hang beta-busy`},
				{`hang beta-back`},
			})
	}
	d.start()
	dirs, before, old := map[string]string{}, map[string]wokenMembers{}, map[string][]int{}
	for _, wi := range wis {
		d.pf(t, "run", "start", wi)
		dirs[wi] = lifecycleDir(d, wi)
	}
	states := func(d *v1Daemon, wi, text string) (out []string) {
		rows := relayMailboxRows(t, relayMailbox(d, readWokenMembers(t, d, wi).Agents["beta"]))
		for _, mail := range rows.mail {
			for _, status := range rows.status {
				if strings.Contains(mail.Text, text) && status.Status == mail.ID {
					out = append(out, status.State)
				}
			}
		}
		return out
	}
	for _, wi := range wis {
		waitUntil(t, 60*time.Second, wi+": both steps are busy and the first letter arrived", func() bool {
			return wokenArtifact(dirs[wi], "alpha-ready") && slices.Contains(states(d, wi, "LETTER_ONE"), "delivered")
		})
		before[wi], old[wi] = readWokenMembers(t, d, wi), orphanPIDs(wi)
	}
	if got := states(d, pending, "LETTER_TWO"); slices.Contains(got, "delivered") {
		t.Fatalf("the second letter must still be pending: %v", got)
	}

	d.crash()
	for _, wi := range wis {
		if len(orphanPIDs(wi)) == 0 {
			t.Fatalf("%s: no step process survived the station", wi)
		}
	}
	d2 := restartSameDaemon(t, d, "woken-restart.log")

	// told lists when a ticket's butler was woken with all these event fields.
	told := func(wi string, fields ...string) (at []time.Time) {
		for _, row := range butlerJournal(t, d2) {
			text, _ := row["text"].(string)
			if row["type"] == "butler_prompt" && row["wi"] == wi &&
				!slices.ContainsFunc(fields, func(field string) bool { return !strings.Contains(text, field) }) {
				stamp, err := time.Parse(time.RFC3339Nano, row["at"].(string))
				if err != nil {
					t.Fatal(err)
				}
				at = append(at, stamp)
			}
		}
		return at
	}
	failures := func(wi string) int {
		return len(told(wi, `"kind":"member.failed"`, `"step":"beta"`, `"cause":"station_restart"`, before[wi].Woken["beta"].Session))
	}
	waitUntil(t, 90*time.Second, "the pending letter woke beta and both ticket butlers heard of their member", func() bool {
		return wokenArtifact(dirs[pending], "beta-back") && slices.Contains(states(d2, pending, "LETTER_TWO"), "delivered") &&
			failures(pending) > 0 && failures(quiet) > 0
	})
	if after := readWokenMembers(t, d2, pending); after.Woken["beta"].Session != before[pending].Woken["beta"].Session ||
		after.Agents["beta"] != before[pending].Agents["beta"] {
		t.Fatalf("beta must keep its address and session: %+v, was %+v", after, before[pending])
	}
	for _, wi := range wis {
		// The fake ticket butler answers run.recovered with --resume; nothing may start alpha before that.
		waitUntil(t, 60*time.Second, wi+": alpha resumed", func() bool { return wokenArtifact(dirs[wi], "alpha-resumed") })
		var steps []lifecycleEntry
		for _, entry := range lifecycleLedger(t, dirs[wi]) {
			if entry.Change.Session != "" {
				steps = append(steps, entry)
			}
		}
		if len(steps) != 3 || steps[1].Change.Cause != "station_restart" || steps[2].Change.Kind != "step.started" ||
			steps[2].Change.Session != steps[0].Change.Session {
			t.Fatalf("%s: alpha must end once and resume its session once: %+v", wi, steps)
		}
		resumed, err := time.Parse(time.RFC3339Nano, steps[2].At)
		if recovered := told(wi, `"kind":"run.recovered"`); err != nil || len(recovered) != 1 || resumed.Before(recovered[0]) {
			t.Fatalf("%s: alpha started at %s, its butler was told at %v (%v)", wi, steps[2].At, recovered, err)
		}
		if n := failures(wi); n != 1 {
			t.Fatalf("%s: the ticket butler heard of its interrupted member %d times", wi, n)
		}
		if n := wokenReads(t, d2, before[wi].Woken["beta"].Session, "LETTER_ONE"); n != 1 {
			t.Fatalf("%s: the first letter reached beta %d times", wi, n)
		}
		for _, pid := range orphanPIDs(wi) {
			if slices.Contains(old[wi], pid) {
				t.Fatalf("%s: process %d survived the restart", wi, pid)
			}
		}
	}
	betas := func(wi string) (n int) {
		for _, row := range committedRows[map[string]any](t, filepath.Join(dirs[wi], "logs", "fake-dispatches.jsonl")) {
			if row["step_id"] == "beta" {
				n++
			}
		}
		return n
	}
	if betas(pending) != 2 || betas(quiet) != 1 {
		t.Fatalf("only a pending letter may start beta again: %d and %d processes", betas(pending), betas(quiet))
	}
	if n := wokenReads(t, d2, before[pending].Woken["beta"].Session, "LETTER_TWO"); n != 1 {
		t.Fatalf("the pending letter reached beta %d times", n)
	}
}
