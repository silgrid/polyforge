package test

// carries: packages/execution/src/tools/start.ts, packages/execution/src/guard/members.ts, packages/execution/src/station/connect.ts, packages/execution/src/station/projects.ts, packages/messaging/src/mailbox/*, apps/station/src/services.ts, test/fakepi/*

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func wokenLane(t *testing.T, inst *v1Install) {
	t.Helper()
	dir := copyWorkflowsTrees(t, nil, filepath.Join(inst.root, "workflows"))
	lane := filepath.Join(dir, vehicleLane)
	if err := os.RemoveAll(lane); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(lane, 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"alpha.md": "# Alpha：写实现\n读票和验收，完成后交接。\n",
		"beta.md":  "# Beta：独立检查\n收信后回信，等正式派发再交接。\n",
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
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(lane, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	inst.strippedWF = dir
}

func wokenCapsule(d *v1Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

func wokenMembers(t *testing.T, d *v1Daemon, wi string) struct {
	Agents map[string]string `json:"agents"`
	Butler string            `json:"butler"`
	Woken  map[string]struct {
		Session string `json:"session"`
		Live    bool   `json:"live"`
	} `json:"woken"`
} {
	t.Helper()
	path := filepath.Join(d.dataDir, "cells", "default", "capsules", ".members", wi+".json")
	raw, err := os.ReadFile(path)
	if err != nil {
		// The member file lives beside the capsule root, not inside it.
		path = filepath.Join(wokenCapsule(d, wi), "..", ".members", wi+".json")
		raw, err = os.ReadFile(path)
		if err != nil {
			t.Fatalf("read members %s: %v", path, err)
		}
	}
	var out struct {
		Agents map[string]string `json:"agents"`
		Butler string            `json:"butler"`
		Woken  map[string]struct {
			Session string `json:"session"`
			Live    bool   `json:"live"`
		} `json:"woken"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("members %s: %v (%s)", path, err, raw)
	}
	return out
}

func readJSONLines[T any](t *testing.T, path string) []T {
	t.Helper()
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []T
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var row T
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("%s: %v (%s)", path, err, line)
		}
		out = append(out, row)
	}
	return out
}

type wokenJournalRow struct {
	Type     string
	Step     string
	SpawnN   int `json:"spawn_n"`
	Session  string
	Cmd      string
	ExitCode *int `json:"exit_code"`
	Output   string
	At       string
	PID      int
	Handle   string
	Text     string
	Role     string
}

func wokenHandoffRows(t *testing.T, dir string) []struct {
	Step, Status, Session string
	Round                 int
	At                    string
	Heads                 map[string]struct {
		Head  string
		Clean bool
	}
} {
	t.Helper()
	return readJSONLines[struct {
		Step, Status, Session string
		Round                 int
		At                    string
		Heads                 map[string]struct {
			Head  string
			Clean bool
		}
	}](t, filepath.Join(dir, "handoffs.jsonl"))
}

type wokenLedgerRow struct{ Kind, Step, Session, Cause string }

func wokenLedgerChange(t *testing.T, dir, kind, step string) []wokenLedgerRow {
	t.Helper()
	type row struct {
		Change wokenLedgerRow `json:"change"`
	}
	var out []wokenLedgerRow
	for _, e := range readJSONLines[row](t, filepath.Join(dir, "ledger.jsonl")) {
		if e.Change.Kind == kind && (step == "" || e.Change.Step == step) {
			out = append(out, e.Change)
		}
	}
	return out
}

func wokenMailboxRows(t *testing.T, d *v1Daemon, fixed string) (mail []struct {
	ID, Text, From, To string
	Status             string
}, statuses []struct {
	Status, State, Reason string
}) {
	t.Helper()
	path := filepath.Join(d.dataDir, "station", "mailbox", "session%3A"+fixed+".jsonl")
	for _, raw := range readJSONLines[json.RawMessage](t, path) {
		var keys map[string]json.RawMessage
		if err := json.Unmarshal(raw, &keys); err != nil {
			t.Fatal(err)
		}
		switch {
		case keys["to"] != nil && keys["from"] != nil && keys["text"] != nil:
			var m struct {
				ID, Text, From, To, Status string
			}
			if err := json.Unmarshal(raw, &m); err != nil {
				t.Fatal(err)
			}
			mail = append(mail, struct {
				ID, Text, From, To string
				Status             string
			}{m.ID, m.Text, m.From, m.To, m.Status})
		case keys["status"] != nil && keys["state"] != nil:
			var s struct {
				Status, State, Reason string
			}
			if err := json.Unmarshal(raw, &s); err != nil {
				t.Fatal(err)
			}
			statuses = append(statuses, struct {
				Status, State, Reason string
			}{s.Status, s.State, s.Reason})
		}
	}
	return mail, statuses
}

func wokenBetaSend() string {
	return `beta=$(sed -n 's/.*"beta":"\([^"]*\)".*/\1/p' "$PF_CAPSULE/../.members/$PF_WI_ID.json"); test -n "$beta" || exit 1; `
}

func wokenAlphaSend() string {
	return `alpha=$(sed -n 's/.*"alpha":"\([^"]*\)".*/\1/p' "$PF_CAPSULE/../.members/$PF_WI_ID.json"); test -n "$alpha" || exit 1; `
}

func wokenRestartEnded(t *testing.T, dir, session string) int {
	t.Helper()
	type row struct {
		Change struct {
			Kind, Session, Cause string
		} `json:"change"`
	}
	n := 0
	for _, e := range readJSONLines[row](t, filepath.Join(dir, "ledger.jsonl")) {
		if e.Change.Kind == "step.ended" && e.Change.Session == session && e.Change.Cause == "station_restart" {
			n++
		}
	}
	return n
}

// TestStepsExchangeMailWhileOneRuns: two session steps run at the same time and
// exchange ordinary mail; the later dispatch promotes the woken step's session
// instead of opening a second one, and its completion record carries the final repository head.
func TestStepsExchangeMailWhileOneRuns(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	wokenLane(t, inst)
	wi := inst.newWI(t, "steps exchange mail while one runs", nil, nil)
	t.Cleanup(func() { killOrphans(wi) })

	alphaCmd := wokenBetaSend() +
		`cd "$PF_CAPSULE/repos/demo-src" && echo alpha >> work.txt && git add -A && git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'alpha work' && ` +
		`pf msg send --to "agent:$beta@localhost" --text ALPHA_TO_BETA --about-wi "$PF_WI_ID" && ` +
		`for i in $(seq 1 600); do pf --json msg inbox --agent 2>/dev/null | grep -q BETA_TO_ALPHA && exit 0; sleep 0.1; done; exit 1`
	betaCmd := wokenAlphaSend() +
		`touch "$PF_CAPSULE/artifacts/beta-started" && ` +
		`for i in $(seq 1 600); do pf --json msg inbox --agent 2>/dev/null | grep -q ALPHA_TO_BETA && break; sleep 0.1; done && ` +
		`pf msg send --to "agent:$alpha@localhost" --text BETA_TO_ALPHA --about-wi "$PF_WI_ID" && ` +
		`for i in $(seq 1 1200); do pf --json agent self 2>/dev/null | grep -Eq '"round": *[1-9]' && break; sleep 0.1; done && ` +
		`pf --json agent self | grep -Eq '"round": *[1-9]' || exit 1; ` +
		`cd "$PF_CAPSULE/repos/demo-src" && echo beta >> work.txt && git add -A && git -c user.name=fake-agent -c user.email=fake-agent@invalid commit -q -m 'beta work'`

	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"session_turn":  true,
		"project_steps": []string{"alpha", "beta"},
		"by_step": map[string][]map[string]any{
			"alpha": {{"do": "envelope", "id": "alpha", "outcome": "completed", "run": []string{alphaCmd}}},
			"beta":  {{"do": "envelope", "id": "beta", "outcome": "completed", "run": []string{betaCmd}}},
		},
	})
	d := newSessionDaemon(t, inst)
	d.start()
	d.pf(t, "run", "start", wi)
	dir := wokenCapsule(d, wi)

	waitUntil(t, 60*time.Second, "beta woke while alpha was running", func() bool {
		_, err := os.Stat(filepath.Join(dir, "artifacts", "beta-started"))
		return err == nil
	})
	members := wokenMembers(t, d, wi)
	wokenSession := members.Woken["beta"].Session
	if wokenSession == "" || !members.Woken["beta"].Live {
		t.Fatalf("beta is not a live woken member: %+v", members.Woken)
	}

	waitUntil(t, 120*time.Second, "beta handed off", func() bool {
		rows := wokenHandoffRows(t, dir)
		return len(rows) >= 2 && rows[len(rows)-1].Step == "beta" && rows[len(rows)-1].Status == "done"
	})
	handoffs := wokenHandoffRows(t, dir)
	var alphaHandoff, betaHandoff = handoffs[0], handoffs[len(handoffs)-1]
	if alphaHandoff.Step != "alpha" || betaHandoff.Step != "beta" {
		t.Fatalf("handoffs: %+v", handoffs)
	}
	if betaHandoff.Session != wokenSession {
		t.Fatalf("beta handoff used session %s, want the woken session %s", betaHandoff.Session, wokenSession)
	}
	if got := len(wokenLedgerChange(t, dir, "step.started", "beta")); got != 1 {
		t.Fatalf("beta was dispatched %d times, want one promotion: %+v", got, wokenLedgerChange(t, dir, "step.started", "beta"))
	}
	dispatches := readJSONLines[map[string]any](t, filepath.Join(dir, "logs", "fake-dispatches.jsonl"))
	betaSpawns := 0
	for _, row := range dispatches {
		if row["step_id"] == "beta" {
			betaSpawns++
		}
	}
	if betaSpawns != 1 {
		t.Fatalf("beta spawned %d times, want one session: %+v", betaSpawns, dispatches)
	}

	// Overlap: beta started before alpha finished; the mail loops both read the other side's letter.
	journal := readJSONLines[wokenJournalRow](t, filepath.Join(dir, "logs", "fakepi.jsonl"))
	var betaStart time.Time
	gotBetaMail, gotAlphaMail := false, false
	for _, row := range journal {
		if row.Type == "by_step" && row.Step == "beta" && betaStart.IsZero() {
			betaStart, _ = time.Parse(time.RFC3339Nano, row.At)
		}
		if row.Type == "run" {
			if row.ExitCode != nil && *row.ExitCode == 0 && strings.Contains(row.Cmd, "BETA_TO_ALPHA") && strings.Contains(row.Cmd, "inbox") {
				gotAlphaMail = true
			}
			if row.ExitCode != nil && *row.ExitCode == 0 && strings.Contains(row.Cmd, "ALPHA_TO_BETA") && strings.Contains(row.Cmd, "inbox") {
				gotBetaMail = true
			}
		}
	}
	alphaAt, err := time.Parse(time.RFC3339Nano, alphaHandoff.At)
	if betaStart.IsZero() || err != nil || !betaStart.Before(alphaAt) {
		t.Fatalf("beta started at %v, alpha handed off at %s: the two steps did not overlap", betaStart, alphaHandoff.At)
	}
	if !gotAlphaMail || !gotBetaMail {
		t.Fatalf("mail was not read on both sides: alpha=%v beta=%v", gotAlphaMail, gotBetaMail)
	}

	// The completion record carries the final repository head (beta's commit, after alpha's).
	repo := filepath.Join(dir, "repos", "demo-src")
	out, err := exec.Command("git", "-C", repo, "rev-parse", "HEAD").Output()
	if err != nil {
		t.Fatalf("repo head: %v", err)
	}
	head := strings.TrimSpace(string(out))
	if head == remote.head {
		t.Fatalf("the repo head %s never moved past the base", head)
	}
	if betaHandoff.Heads["demo-src"].Head != head {
		t.Fatalf("beta handoff head %q, want final repo head %q", betaHandoff.Heads["demo-src"].Head, head)
	}
	if alphaHandoff.Heads["demo-src"].Head == head {
		t.Fatalf("alpha handoff already carries beta's head %s", head)
	}
}

// TestWokenStepsSurviveKill9: two tickets are interrupted by SIGKILL, each ticket
// butler gets its own member.failed, a pending letter is redelivered and wakes its
// recipient, the current step waits for --resume, and no process or delivery is
// duplicated.
func TestWokenStepsSurviveKill9(t *testing.T) {
	inst := newV1Install(t)
	wokenLane(t, inst)
	wis := []string{
		inst.newWI(t, "kill -9 woken steps first ticket", nil, nil),
		inst.newWI(t, "kill -9 woken steps second ticket", nil, nil),
	}
	t.Cleanup(func() {
		for _, wi := range wis {
			killOrphans(wi)
		}
	})

	for _, wi := range wis {
		alphaCmd := wokenBetaSend() +
			`pf msg send --to "agent:$beta@localhost" --text ALPHA_TO_BETA_ONE --about-wi "$PF_WI_ID" && ` +
			`for i in $(seq 1 600); do [ -f "$PF_CAPSULE/artifacts/beta-first" ] && break; sleep 0.1; done && test -f "$PF_CAPSULE/artifacts/beta-first" && ` +
			`pf msg send --to "agent:$beta@localhost" --text ALPHA_TO_BETA_TWO --about-wi "$PF_WI_ID" && touch "$PF_CAPSULE/artifacts/alpha-ready" && ` +
			`while true; do sleep 1; done`
		betaOne := []string{
			`touch "$PF_CAPSULE/artifacts/beta-started"`,
			`sleep 2`,
			`touch "$PF_CAPSULE/artifacts/beta-first"`,
			`while true; do sleep 1; done`,
		}
		betaTwo := []string{
			wokenAlphaSend() + `for i in $(seq 1 600); do pf --json msg inbox --agent 2>/dev/null | grep -q ALPHA_TO_BETA_TWO && break; sleep 0.1; done; pf --json msg inbox --agent > "$PF_CAPSULE/artifacts/beta-inbox.json"`,
			`touch "$PF_CAPSULE/artifacts/beta-back"`,
			`sleep 3`,
			`while true; do sleep 1; done`,
		}
		alphaResumed := `touch "$PF_CAPSULE/artifacts/alpha-resumed" && while true; do sleep 1; done`
		writePlanExtra(t, inst, wi, nil, nil, map[string]any{
			"session_turn":  true,
			"project_steps": []string{"alpha", "beta"},
			"by_step": map[string][]map[string]any{
				"alpha": {
					{"do": "envelope", "id": "alpha", "outcome": "completed", "run": []string{alphaCmd}},
					{"do": "envelope", "id": "alpha", "outcome": "completed", "run": []string{alphaResumed}},
				},
				"beta": {
					{"do": "envelope", "id": "beta", "outcome": "completed", "run": betaOne},
					{"do": "envelope", "id": "beta", "outcome": "completed", "run": betaTwo},
				},
			},
		})
	}

	d := newSessionDaemon(t, inst)
	d.start()
	dirs := map[string]string{}
	betaFixed := map[string]string{}
	oldPIDs := map[string][]int{}
	for _, wi := range wis {
		d.pf(t, "run", "start", wi)
		dirs[wi] = wokenCapsule(d, wi)
		members := wokenMembers(t, d, wi)
		betaFixed[wi] = members.Agents["beta"]
		if betaFixed[wi] == "" {
			t.Fatalf("%s: no beta fixed address: %+v", wi, members.Agents)
		}
	}
	for _, wi := range wis {
		waitUntil(t, 60*time.Second, wi+": alpha sent both letters and beta is awake", func() bool {
			_, a := os.Stat(filepath.Join(dirs[wi], "artifacts", "alpha-ready"))
			_, b := os.Stat(filepath.Join(dirs[wi], "artifacts", "beta-first"))
			return a == nil && b == nil
		})
	}
	// The first letter is delivered into the woken session; the second is still pending while beta is busy.
	ready := func() bool {
		for _, wi := range wis {
			mail, statuses := wokenMailboxRows(t, d, betaFixed[wi])
			one, two := "", ""
			for _, m := range mail {
				if strings.Contains(m.Text, "ALPHA_TO_BETA_ONE") {
					one = m.ID
				}
				if strings.Contains(m.Text, "ALPHA_TO_BETA_TWO") {
					two = m.ID
				}
			}
			state := func(id string) string {
				state := "pending"
				for _, s := range statuses {
					if s.Status == id {
						state = s.State
					}
				}
				return state
			}
			if one == "" || two == "" || state(one) != "delivered" || state(two) != "pending" {
				return false
			}
		}
		return true
	}
	if !func() bool {
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if ready() {
				return true
			}
			time.Sleep(50 * time.Millisecond)
		}
		return false
	}() {
		for _, wi := range wis {
			mail, statuses := wokenMailboxRows(t, d, betaFixed[wi])
			t.Logf("%s mailbox: mail=%+v statuses=%+v", wi, mail, statuses)
			for _, row := range readJSONLines[wokenJournalRow](t, filepath.Join(dirs[wi], "logs", "fakepi.jsonl")) {
				t.Logf("%s journal %s %s", wi, row.Type, row.Cmd)
			}
		}
		t.Fatal("first letters not delivered or second letters not pending")
	}
	oldWoken := map[string]string{}
	for _, wi := range wis {
		oldPIDs[wi] = orphanPIDs(wi)
		if len(oldPIDs[wi]) < 2 {
			t.Fatalf("%s: expected alpha and beta processes, got %v", wi, oldPIDs[wi])
		}
		oldWoken[wi] = wokenMembers(t, d, wi).Woken["beta"].Session
		if oldWoken[wi] == "" {
			t.Fatalf("%s: no woken beta session before the crash", wi)
		}
	}

	d.crash()
	waitUntil(t, 10*time.Second, "step processes survived the station kill", func() bool {
		for _, wi := range wis {
			if len(orphanPIDs(wi)) == 0 {
				return false
			}
		}
		return true
	})

	d2 := restartSameDaemon(t, d, "woken-restart.log")
	// Old processes are reaped; the current step alpha does not start on its own.
	waitUntil(t, 30*time.Second, "old step processes reaped after restart", func() bool {
		alive := map[int]bool{}
		for _, wi := range wis {
			for _, pid := range orphanPIDs(wi) {
				alive[pid] = true
			}
		}
		for _, pids := range oldPIDs {
			for _, pid := range pids {
				if alive[pid] {
					return false
				}
			}
		}
		return true
	})
	time.Sleep(1500 * time.Millisecond)
	for _, wi := range wis {
		for _, pid := range orphanPIDs(wi) {
			if envHas(pid, "PF_STEP=alpha") {
				t.Fatalf("%s: alpha started on its own after restart (pid %d)", wi, pid)
			}
		}
	}

	// Both letters survive the crash; the pending one stays pending until its recipient wakes.
	for _, wi := range wis {
		mail, statuses := wokenMailboxRows(t, d2, betaFixed[wi])
		one, two := "", ""
		for _, m := range mail {
			if strings.Contains(m.Text, "ALPHA_TO_BETA_ONE") {
				if one != "" {
					t.Fatalf("%s: duplicate message row for the first letter: %+v", wi, mail)
				}
				one = m.ID
			}
			if strings.Contains(m.Text, "ALPHA_TO_BETA_TWO") {
				if two != "" {
					t.Fatalf("%s: duplicate message row for the second letter: %+v", wi, mail)
				}
				two = m.ID
			}
		}
		if one == "" || two == "" {
			t.Fatalf("%s: lost a letter across restart: %+v", wi, mail)
		}
		state := func(id string) (string, int) {
			state, n := "pending", 0
			for _, s := range statuses {
				if s.Status == id && s.State == "delivered" {
					state, n = "delivered", n+1
				}
			}
			return state, n
		}
		if st, n := state(one); st != "delivered" || n != 1 {
			t.Fatalf("%s: first letter after restart: state=%s delivered=%d", wi, st, n)
		}
	}

	// Member.failed reaches each ticket's butler once, naming the interrupted woken member.
	waitUntil(t, 90*time.Second, "both ticket butlers received member.failed", func() bool {
		seen := map[string]int{}
		for _, row := range butlerJournal(t, d2) {
			if row["type"] != "butler_prompt" || row["role"] != "ticket" {
				continue
			}
			text, _ := row["text"].(string)
			if !strings.Contains(text, `"kind":"member.failed"`) || !strings.Contains(text, `"step":"beta"`) || !strings.Contains(text, `"cause":"station_restart"`) {
				continue
			}
			for _, wi := range wis {
				if strings.Contains(text, `"wi":"`+wi+`"`) && strings.Contains(text, `"session":"`+oldWoken[wi]+`"`) {
					seen[wi]++
				}
			}
		}
		for _, wi := range wis {
			if seen[wi] == 0 {
				return false
			}
		}
		return true
	})

	// The pending letter wakes beta again; it is delivered exactly once after the restart.
	waitUntil(t, 90*time.Second, "beta woke for the pending letter after restart", func() bool {
		for _, wi := range wis {
			if _, err := os.Stat(filepath.Join(dirs[wi], "artifacts", "beta-back")); err != nil {
				return false
			}
		}
		return true
	})
	waitUntil(t, 30*time.Second, "pending letters delivered once after restart", func() bool {
		for _, wi := range wis {
			mail, statuses := wokenMailboxRows(t, d2, betaFixed[wi])
			var two string
			for _, m := range mail {
				if strings.Contains(m.Text, "ALPHA_TO_BETA_TWO") {
					two = m.ID
				}
			}
			delivered := 0
			for _, s := range statuses {
				if s.Status == two && s.State == "delivered" {
					delivered++
				}
			}
			if two == "" || delivered != 1 {
				return false
			}
		}
		return true
	})

	// The interrupted current step waits for the butler's --resume and keeps its session.
	for _, wi := range wis {
		starts := wokenLedgerChange(t, dirs[wi], "step.started", "alpha")
		if len(starts) == 0 || wokenRestartEnded(t, dirs[wi], starts[0].Session) != 1 {
			t.Fatalf("%s: no station_restart end recorded for alpha session", wi)
		}
	}
	for _, wi := range wis {
		d2.pf(t, "agent", "start", "--role", "step", wi, "alpha", "--resume")
	}
	waitUntil(t, 90*time.Second, "alpha resumed with the same session", func() bool {
		for _, wi := range wis {
			if _, err := os.Stat(filepath.Join(dirs[wi], "artifacts", "alpha-resumed")); err != nil {
				return false
			}
			starts := wokenLedgerChange(t, dirs[wi], "step.started", "alpha")
			if len(starts) < 2 {
				return false
			}
			if starts[len(starts)-1].Session != starts[0].Session {
				return false
			}
		}
		return true
	})

	// No step survived past the restart and no duplicate member.failed reached a ticket butler.
	for _, wi := range wis {
		count := 0
		for _, row := range butlerJournal(t, d2) {
			if row["type"] != "butler_prompt" || row["role"] != "ticket" {
				continue
			}
			text, _ := row["text"].(string)
			if strings.Contains(text, `"wi":"`+wi+`"`) && strings.Contains(text, `"kind":"member.failed"`) && strings.Contains(text, `"step":"beta"`) {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("%s: ticket butler saw %d member.failed events, want 1", wi, count)
		}
	}
	for _, pids := range oldPIDs {
		for _, pid := range pids {
			if syscall.Kill(pid, 0) == nil {
				t.Fatalf("old process %d survived the restart", pid)
			}
		}
	}
}

func envHas(pid int, marker string) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid))
	if err != nil {
		return false
	}
	for _, kv := range strings.Split(string(raw), "\x00") {
		if kv == marker {
			return true
		}
	}
	return false
}
