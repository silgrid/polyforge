package test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// v2 m3 (v2-converge §6, §8 tier four): recovering a work item held by a
// dead daemon needs NO special takeover machinery — only two ordinary
// concepts:
//
//  1. an admin/maintainer force-ENDS the stale session (WI -> queued; the
//     old holder is fenced because its secret does not match), and
//  2. any daemon claims it normally; the claim restores progress from the
//     aihub capsule revision chain (prepareCapsule clone + the
//     refs/pf-task carrier lane for task repos) and the project resumes
//     from the guard's interrupted round.
//
// This scenario is the acceptance oracle of that claim: daemon A runs the
// WI through its first step (fix, which commits to a task repo) and is
// parked on the second (review); A is then killed hard (SIGKILL, and
// its step process reaped: the machine is gone); an admin force-ends the
// session; daemon B (different machine id, data dir and workspace) claims
// the queued WI with a plain `pf submit`.
//
//   - B resumes at the step AFTER the last completed one: fix is not
//     re-dispatched on B;
//   - A's task-repo commit, which reached aihub through the carrier ref,
//     is present in B's clone;
//   - every late write from A's old secret is rejected: the git face
//     (GIT-401 naming the new holder), a real git push, and the
//     session-fenced session-end verdict;
//   - A restarting later neither resurrects nor double-runs the WI: its
//     restart session verify sees the session is not its own and
//     releases (kill tree, quarantine, session_released, no hub change).
func TestEndSessionRecovery(t *testing.T) { // suite: kill9
	inst, remote := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "m3: end-session + normal claim resumes from the chain",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed",
				"run": []string{`cd repos/demo-src && echo "$PF_WI_ID" >work.txt && git add work.txt && git -c user.name=fixture -c user.email=fixture@example.invalid commit -m work`}},
			// Daemon A parks alive on the second step (the stuck holder).
			{"do": "envelope", "id": "review", "park": true},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })

	daemonA := newSessionDaemon(t, inst, optMachineID("m-e2e-a"))
	capA := submitSessionPlan(t, daemonA, wi)

	// A: the first step done, the second dispatched and parked.
	waitUntil(t, 90*time.Second, "fix never handed off", func() bool {
		return fixCompleted(t, capA)
	})
	waitReviewRound(t, capA, 3)
	waitUntil(t, 30*time.Second, "A's step never parked", func() bool {
		for _, rec := range fakeJournal(t, capA) {
			if rec["type"] == "park" && rec["step"] == "review" && rec["spawn_n"] == float64(3) {
				return true
			}
		}
		return false
	})
	repoA := filepath.Join(capA, "repos", "demo-src")
	codeHead := strings.TrimSpace(gitRun(t, repoA, "rev-parse", "HEAD"))
	if codeHead == remote.head {
		t.Fatalf("the fix step left no task-repo commit (HEAD %s == origin %s)", codeHead, remote.head)
	}
	preSpawns := claimDispatchCount(t, capA)
	if preSpawns != 2 {
		t.Fatalf("daemon A dispatched %d step processes, want 2", preSpawns)
	}

	// The takeover can recover only what the hub holds: both the task
	// carrier and A's complete run, dispatch and hand-off records.
	waitUntil(t, 60*time.Second, "A's work never fully reached aihub", func() bool {
		ref := exec.Command("git", "--git-dir", inst.bareRepo(wi), "rev-parse", "--verify", "-q", "refs/pf-task/demo-src")
		out, err := ref.Output()
		if err != nil || strings.TrimSpace(string(out)) != codeHead {
			return false
		}
		if inst.bareCommitCount(t, wi) == 0 {
			return false
		}
		for _, file := range []string{"run.json", "ledger.jsonl", "handoffs.jsonl"} {
			local, err := os.ReadFile(filepath.Join(capA, file))
			if err != nil || !inst.bareHasPath(t, wi, file) || inst.bareFileAtMain(t, wi, file) != string(local) {
				return false
			}
		}
		return true
	})

	// Establish the fencing baseline while A still holds the session.
	sessA := inst.sessionOf(t, wi)
	oldSecret := persistedSecret(t, daemonA, wi)
	if fp := api.SessionFingerprint(oldSecret); fp != sessA.Fingerprint {
		t.Fatalf("A's persisted secret does not hash to the public fingerprint (%s != %s)", fp, sessA.Fingerprint)
	}
	gitFace := inst.url + "/git/" + wi + ".git/info/refs?service=git-receive-pack"
	if code, _, body := httpStatusOf("GET", gitFace, wi, oldSecret); code != 200 {
		t.Fatalf("pre-end credential probe: HTTP %d: %s", code, body)
	}

	// A dies hard; its step process dies with the machine.
	daemonA.crash()
	killOrphans(wi)

	// The admin force-ends the stale session: the WI returns to queued,
	// the session row is gone, an audit event names the old fingerprint.
	endSession(t, inst, wi, "m3 acceptance: holder is dead")
	inst.waitWIStatus(t, wi, "ready", 15*time.Second)
	if s := inst.sessionOf(t, wi); s.Fingerprint != "" {
		t.Fatalf("force-end left a session behind: %+v", s)
	}

	// The old secret is fenced everywhere it could write (queued: no
	// holder at all).
	assertStaleWritesRejected(t, inst, wi, oldSecret, "")

	// Keep review parked on B while A restarts. The decision after fix
	// consumed a round, so the third dispatch must be review@4.
	inst.setPlan(t, wi, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "park": true},
		{"do": "envelope", "id": "review", "park": true},
	})

	// Daemon B: another machine, another data dir, a PLAIN claim.
	prepareSessionPlan(t, inst, wi)
	daemonB := newSessionDaemon(t, inst, optMachineID("m-e2e-b"))
	daemonB.start()
	pf468Primary(t, inst, "m-e2e-b")
	daemonB.pf(t, "submit", wi)
	var sessB wiSession
	waitUntil(t, 30*time.Second, "B never claimed the queued WI", func() bool {
		sessB = inst.sessionOf(t, wi)
		return sessB.Fingerprint != "" && sessB.Machine == "m-e2e-b"
	})
	if sessB.Fingerprint == sessA.Fingerprint {
		t.Fatal("B holds A's session")
	}

	// B resumed at the interrupted step (the last one) and parks on it.
	capB := hostCapsule(daemonB, wi)
	waitReviewRound(t, capB, 4)
	waitUntil(t, 30*time.Second, "B's review never parked", func() bool {
		for _, rec := range fakeJournal(t, capB) {
			if rec["type"] == "park" && rec["step"] == "review" && rec["spawn_n"] == float64(4) {
				return true
			}
		}
		return false
	})
	if !fixCompleted(t, capB) || len(boundaryStarts(t, capB, "fix")) != 1 || len(boundaryStarts(t, capB, "review")) != 2 {
		t.Fatalf("B did not resume at review: %+v", boundaryLedger(t, capB))
	}
	if n := claimDispatchCount(t, capB); n != preSpawns+1 {
		t.Fatalf("B's ledger holds %d dispatches, want %d (A's 2 + the re-run review)", n, preSpawns+1)
	}

	// A's task-repo commit, carried through aihub, is in B's clone.
	repoB := filepath.Join(capB, "repos", "demo-src")
	if head := strings.TrimSpace(gitRun(t, repoB, "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("B's task repo at %s, want A's commit %s", head, codeHead)
	}
	if b, err := os.ReadFile(filepath.Join(repoB, "work.txt")); err != nil || !strings.Contains(string(b), wi) {
		t.Fatalf("A's work.txt is missing from B's clone: %q, %v", b, err)
	}

	// Late writes from A's old secret are rejected, now naming B.
	assertStaleWritesRejected(t, inst, wi, oldSecret, sessB.Fingerprint)

	// B keeps running with its review step parked: a LIVE step process
	// for the same WI id on the same kernel. A's restart release sweeps
	// by PF_WI_ID AND PF_DAEMON_ID, so it must leave B's process alone
	// (on one host both daemons share the kernel).
	stBefore := inst.wiStatus(t, wi)
	stepPIDsBefore := daemonStepPIDs(wi, "m-e2e-b")
	if len(stepPIDsBefore) == 0 {
		t.Fatal("B's parked review step has no live process to protect")
	}
	spawnsAtRelease := claimDispatchCount(t, capB)

	// A restarts later: its restart session verify sees the WI is held by
	// another session and releases — no resurrection, no double-run, no
	// hub transition, the capsule quarantined.
	daemonA2 := restartSameDaemon(t, daemonA, "daemonA2.log")
	waitUntil(t, 30*time.Second, "A never released its stale session", func() bool {
		snap, err := daemonA2.watchOf(wi)
		if err == nil && snap.WorkItem == wi {
			for _, event := range snap.Events {
				if event.Kind == "session_released" {
					return true
				}
			}
		}
		return false
	})
	for _, j := range daemonA2.status(t).Jobs {
		if j.WorkItemID == wi {
			t.Fatalf("restarted daemon A still holds a job for %s", wi)
		}
	}
	if st := inst.wiStatus(t, wi); st != stBefore {
		t.Fatalf("A's restart moved the hub state: %q, was %q", st, stBefore)
	}
	for _, pid := range stepPIDsBefore {
		if syscall.Kill(pid, 0) != nil {
			t.Fatalf("A's restart release killed B's live step process %d", pid)
		}
	}
	if s := inst.sessionOf(t, wi); s.Fingerprint != sessB.Fingerprint {
		t.Fatalf("A's restart touched B's session: %+v", s)
	}
	quarantined := false
	ents, _ := os.ReadDir(filepath.Dir(capA))
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), wi+".quarantined.") {
			quarantined = true
		}
	}
	if _, err := os.Stat(capA); !quarantined || !os.IsNotExist(err) {
		t.Fatal("A's stale capsule was not quarantined")
	}
	// No double-run: B's chain-wide dispatch count did not move.
	time.Sleep(2 * time.Second)
	if pids := daemonStepPIDs(wi, "m-e2e-a"); len(pids) != 0 {
		t.Fatalf("released daemon A still has step processes: %v", pids)
	}
	if n := claimDispatchCount(t, capB); n != spawnsAtRelease {
		t.Fatalf("a dispatch appeared after A's restart: %d, want %d", n, spawnsAtRelease)
	}
}

func claimDispatchCount(t *testing.T, dir string) int {
	t.Helper()
	n := 0
	for _, change := range boundaryLedger(t, dir) {
		if change.Kind == "step.started" {
			n++
		}
	}
	return n
}

func fixCompleted(t *testing.T, dir string) bool {
	t.Helper()
	type handoff struct {
		Step, Status, Session string
		Round                 int
	}
	rows := committedRows[handoff](t, filepath.Join(dir, "handoffs.jsonl"))
	if len(rows) != 1 || rows[0].Step != "fix" || rows[0].Status != "done" || rows[0].Round != 1 {
		return false
	}
	ledger := boundaryLedger(t, dir)
	return len(ledger) >= 3 && ledger[1].Kind == "step.started" && ledger[1].Step == "fix" && ledger[1].Session == rows[0].Session &&
		ledger[2].Kind == "step.handed_off" && ledger[2].Session == rows[0].Session
}

func waitReviewRound(t *testing.T, dir string, round int) {
	t.Helper()
	waitDeadline(t, 60*time.Second, func() string {
		return "review not in progress at round " + strconv.Itoa(round) + "; guard status=" + boundaryStatus(t, dir)
	}, func() bool {
		var run struct {
			Status, Step, Awaiting, Session string
			Round                           int
		}
		data, err := os.ReadFile(filepath.Join(dir, "run.json"))
		return err == nil && json.Unmarshal(data, &run) == nil && run.Status == "active" && run.Awaiting == "session" &&
			run.Session != "" && run.Step == "review" && run.Round == round
	})
}

func persistedSecret(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	var secret string
	waitUntil(t, 15*time.Second, "daemon never persisted its session secret", func() bool {
		secret = claimIntent(t, d, wi)
		return secret != ""
	})
	return secret
}

// endSession force-ends the held session through the operator CLI
// (`pf ops end-session`, the human's admin key, aihub-direct: no daemon).
func endSession(t *testing.T, inst *v1Install, wi, reason string) {
	t.Helper()
	out := inst.pf(t, "ops", "end-session", wi, "--reason", reason)
	if !strings.Contains(out, "ready") || !strings.Contains(out, "pf submit") {
		t.Fatalf("end-session answer: %q", out)
	}
}

// assertStaleWritesRejected proves the old secret cannot write:
// the git proxy refuses it GIT-401 (naming holderFP when one exists), a
// real git push fails authentication, and the session-fenced end verdict
// is refused without touching the work item.
func assertStaleWritesRejected(t *testing.T, inst *v1Install, wi, secret, holderFP string) {
	t.Helper()
	gitFace := inst.url + "/git/" + wi + ".git/info/refs?service=git-receive-pack"
	waitUntil(t, 30*time.Second, "old credential still accepted by the git face", func() bool {
		code, hdr, body := httpStatusOf("GET", gitFace, wi, secret)
		return code == 401 && strings.Contains(hdr.Get("X-PF-Git-Error"), "GIT-401") &&
			(holderFP == "" || strings.Contains(body, holderFP))
	})

	pushTmp := shortTmp(t, "pfm3push")
	gitRun(t, "", "init", "-q", "-b", "main", pushTmp)
	gitRun(t, pushTmp, "commit", "--allow-empty", "-m", "stale push attempt")
	askpass := filepath.Join(pushTmp, "askpass.sh")
	script := "#!/bin/sh\ncase \"$1\" in Username*) printf '%s\\n' '" + wi + "';; *) printf '%s\\n' '" + secret + "';; esac\n"
	if err := os.WriteFile(askpass, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "push", inst.url+"/git/"+wi+".git", "HEAD:refs/heads/main")
	cmd.Dir = pushTmp
	cmd.Env = append(os.Environ(), "GIT_ASKPASS="+askpass, "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("stale push was accepted: %s", out)
	}
	if !strings.Contains(string(out), "Authentication failed") && !strings.Contains(string(out), "401") {
		t.Fatalf("stale push failed for the wrong reason: %s", out)
	}

	before := inst.wiStatus(t, wi)
	err = inst.client.SessionEnd(wi, api.SessionEndRequest{SessionID: secret, Status: api.StatusFailed})
	if err == nil {
		t.Fatal("the old secret's session-end was accepted")
	}
	if got := apiReason(t, err); got != "STALE_SESSION" {
		t.Fatalf("stale session-end refused with %q, want STALE_SESSION", got)
	}
	if after := inst.wiStatus(t, wi); after != before {
		t.Fatalf("a refused stale end moved the WI: %s -> %s", before, after)
	}
}

// daemonStepPIDs lists live pids carrying BOTH the WI's and the daemon's
// env markers (the pair the daemon's orphan sweep keys on).
func daemonStepPIDs(wi, daemonID string) []int {
	var out []int
	for _, pid := range orphanPIDs(wi) {
		raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/environ")
		if err != nil {
			continue
		}
		for _, kv := range strings.Split(string(raw), "\x00") {
			if kv == "PF_DAEMON_ID="+daemonID {
				out = append(out, pid)
				break
			}
		}
	}
	return out
}
