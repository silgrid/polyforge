package git

// Direct unit tests for the git janitor (polyforge#286 dev.30
// AIHUBMAINT): a pass gives a repo whose last full gc is a week old — or
// never ran — one full `git gc` (not --auto: a work item's small repo
// never reaches gc.auto's loose-object threshold), records its time in
// the repo's marker file and logs the size before and after; a repo gc'd
// within the week is left alone, so a second pass is a silent no-op; a
// missing git root is a silent nil no-op.
//
// The git binary is required (the janitor shells out to `git gc`), so the
// same LookPath skip guard the git-chain tests in git_test.go use is
// applied here.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// requireGitBin skips the test when git or the shell is unavailable
// (mirrors the guard in newGitEnv).
func requireGitBin(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skipf("git binary not found: %v", err)
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skipf("bash not found: %v", err)
	}
}

// gitStdin runs git in repo with input fed on stdin; fails the test on
// error. (runGit/mustGit in git_test.go have no stdin support.)
func gitStdin(t *testing.T, repo, input string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = repo
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// looseObjects lists the loose objects under <repo>/objects/XX/.
func looseObjects(t *testing.T, repo string) []string {
	t.Helper()
	objs, err := filepath.Glob(filepath.Join(repo, "objects", "[0-9a-f][0-9a-f]", "*"))
	if err != nil {
		t.Fatalf("glob loose objects: %v", err)
	}
	return objs
}

// packFiles lists the pack files under <repo>/objects/pack/.
func packFiles(t *testing.T, repo string) []string {
	t.Helper()
	packs, err := filepath.Glob(filepath.Join(repo, "objects", "pack", "*.pack"))
	if err != nil {
		t.Fatalf("glob pack files: %v", err)
	}
	return packs
}

// objectBytes is the apparent size of the repo's object store — the
// test's own measure, independent of the janitor's logged one.
func objectBytes(t *testing.T, repo string) int64 {
	t.Helper()
	var n int64
	err := filepath.WalkDir(filepath.Join(repo, "objects"), func(_ string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		n += info.Size()
		return nil
	})
	if err != nil {
		t.Fatalf("walk objects: %v", err)
	}
	return n
}

// captureLog swaps the standard logger's output for the duration of fn
// and returns what was written (the janitor reports through log.Printf).
func captureLog(t *testing.T, fn func()) string {
	t.Helper()
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	fn()
	return buf.String()
}

// newJanitorManager builds a Manager over a fresh data dir.
func newJanitorManager(t *testing.T) *Manager {
	t.Helper()
	mgr, err := NewManager(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("git manager: %v", err)
	}
	return mgr
}

// ensureRepo creates the work item's bare repo and answers its path.
func ensureRepo(t *testing.T, mgr *Manager, wiID string) string {
	t.Helper()
	if err := mgr.EnsureBare(wiID); err != nil {
		t.Fatalf("ensure bare %s: %v", wiID, err)
	}
	return mgr.RepoDir(wiID)
}

// seedLooseHistory writes n similar blobs (one shared body, a differing
// last line each), a tree naming them and a commit on refs/heads/main
// into the bare repo with plumbing only, so every object is loose. The
// repo keeps git's default gc config: gc.auto's 6700-object threshold is
// far above n, so `git gc --auto` leaves every one of them loose. It
// answers the commit id.
func seedLooseHistory(t *testing.T, repo string, n int) string {
	t.Helper()
	var body strings.Builder
	for i := 0; i < 32; i++ { // ~2 KiB of hex no zlib stream shrinks much on its own
		sum := sha256.Sum256([]byte(fmt.Sprintf("janitor body %d", i)))
		body.WriteString(hex.EncodeToString(sum[:]) + "\n")
	}
	src := t.TempDir()
	var paths strings.Builder
	for i := 0; i < n; i++ {
		p := filepath.Join(src, fmt.Sprintf("f%04d.txt", i))
		if err := os.WriteFile(p, []byte(fmt.Sprintf("%svariant %d of %s\n", body.String(), i, repo)), 0o644); err != nil {
			t.Fatalf("write seed: %v", err)
		}
		paths.WriteString(p + "\n")
	}
	ids := strings.Fields(gitStdin(t, repo, paths.String(), "hash-object", "-w", "--stdin-paths"))
	if len(ids) != n {
		t.Fatalf("hash-object wrote %d blobs, want %d", len(ids), n)
	}
	var tree strings.Builder
	for i, id := range ids {
		fmt.Fprintf(&tree, "100644 blob %s\tf%04d.txt\n", id, i)
	}
	treeID := gitStdin(t, repo, tree.String(), "mktree")
	commit := strings.TrimSpace(mustGit(t, repo,
		"-c", "user.name=janitor-test",
		"-c", "user.email=janitor-test@example.com",
		"commit-tree", treeID, "-m", "janitor seed"))
	mustGit(t, repo, "update-ref", "refs/heads/main", commit)
	return commit
}

// gcMarkerTime reads the repo's last-full-gc marker (zero: none).
func gcMarkerTime(t *testing.T, repo string) time.Time {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repo, "pf-last-full-gc"))
	if os.IsNotExist(err) {
		return time.Time{}
	}
	if err != nil {
		t.Fatalf("read marker: %v", err)
	}
	at, err := time.Parse(time.RFC3339, strings.TrimSpace(string(raw)))
	if err != nil {
		t.Fatalf("marker %q: %v", raw, err)
	}
	return at
}

// gcLogRe matches the janitor's one success line for a repo.
var gcLogRe = regexp.MustCompile(`git janitor: full gc (\S+): (\d+) -> (\d+) bytes in `)

// loggedSizes answers the before/after sizes the log reports for repo
// (ok false: no success line for it).
func loggedSizes(logged, repoName string) (before, after int64, ok bool) {
	for _, m := range gcLogRe.FindAllStringSubmatch(logged, -1) {
		if m[1] == repoName {
			b, _ := strconv.ParseInt(m[2], 10, 64)
			a, _ := strconv.ParseInt(m[3], 10, 64)
			return b, a, true
		}
	}
	return 0, 0, false
}

// TestGCOnceFullGCPacksASmallRepo: a small repo with git's default gc
// config — what `git gc --auto` never packed — is fully gc'd by the first
// pass: every loose object packed, the object store smaller (by the
// test's own measure and by the before/after sizes the pass logs), the
// marker recording the gc's time. A second pass is a side-effect-free
// no-op — nil, nothing logged, the pack set unchanged, history intact and
// the repo fsck-clean.
func TestGCOnceFullGCPacksASmallRepo(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	repo := ensureRepo(t, mgr, "wi_janitor_small")
	commit := seedLooseHistory(t, repo, 300)
	if loose := len(looseObjects(t, repo)); loose < 302 { // 300 blobs + tree + commit
		t.Fatalf("seeding produced %d loose objects, want >= 302", loose)
	}
	if packs := len(packFiles(t, repo)); packs != 0 {
		t.Fatalf("test bug: seeded repo already contains %d pack file(s)", packs)
	}
	sizeBefore := objectBytes(t, repo)

	j := NewJanitor(mgr, time.Hour)
	start := time.Now().Add(-time.Second)
	var err error
	logged := captureLog(t, func() { err = j.GCOnce() })
	if err != nil {
		t.Fatalf("GCOnce: %v", err)
	}
	if got := len(looseObjects(t, repo)); got != 0 {
		t.Fatalf("one pass left %d loose objects unpacked, want 0 (log: %s)", got, logged)
	}
	packs := packFiles(t, repo)
	if len(packs) == 0 {
		t.Fatalf("one pass packed nothing: no pack file under objects/pack")
	}
	if after := objectBytes(t, repo); after >= sizeBefore {
		t.Fatalf("the object store did not shrink: %d -> %d bytes", sizeBefore, after)
	}
	before, after, ok := loggedSizes(logged, "wi_janitor_small.git")
	if !ok {
		t.Fatalf("the pass logged no full-gc line with sizes for the repo: %q", logged)
	}
	if after >= before {
		t.Fatalf("the logged sizes do not shrink: %d -> %d", before, after)
	}
	if at := gcMarkerTime(t, repo); at.Before(start.Truncate(time.Second)) || at.After(time.Now()) {
		t.Fatalf("marker time %v, want the pass's own time (after %v)", at, start)
	}

	// Second pass: the repo was gc'd within the week — nothing to do.
	var secondErr error
	logged = captureLog(t, func() { secondErr = j.GCOnce() })
	if secondErr != nil {
		t.Fatalf("second GCOnce: %v", secondErr)
	}
	if strings.TrimSpace(logged) != "" {
		t.Fatalf("second GCOnce logged %q, want silence", logged)
	}
	if got := packFiles(t, repo); strings.Join(got, ",") != strings.Join(packs, ",") {
		t.Fatalf("second GCOnce changed the pack set: %v, want %v", got, packs)
	}
	mustGit(t, repo, "fsck", "--strict")
	if head := strings.TrimSpace(mustGit(t, repo, "rev-parse", "refs/heads/main")); head != commit {
		t.Fatalf("main moved across the passes: %s, want %s", head, commit)
	}
}

// TestGCOnceMissingRootIsNoop: a Janitor whose Manager.Root does not
// exist (data dir vanished before the pass) returns nil without error.
func TestGCOnceMissingRootIsNoop(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	// NewManager creates the root; make it missing to simulate a data
	// dir that disappeared before the janitor ran.
	if err := os.RemoveAll(mgr.Root); err != nil {
		t.Fatalf("remove git root: %v", err)
	}
	if err := NewJanitor(mgr, time.Minute).GCOnce(); err != nil {
		t.Fatalf("GCOnce on missing root: %v, want nil", err)
	}
}

// writeGCMarker plants a repo's last-full-gc marker.
func writeGCMarker(t *testing.T, repo string, at time.Time) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(repo, "pf-last-full-gc"), []byte(at.UTC().Format(time.RFC3339)+"\n"), 0o640); err != nil {
		t.Fatalf("write marker: %v", err)
	}
}

// TestPassShareBringsEveryRepoRoundInAWeek: one pass's share is the
// tree's part of a week's passes, rounded up, never below one — 757
// repos (gmi-aihub, 12-04) at the hourly default take five a pass.
func TestPassShareBringsEveryRepoRoundInAWeek(t *testing.T) {
	for _, c := range []struct {
		repos  int
		period time.Duration
		want   int
	}{
		{757, time.Hour, 5}, {168, time.Hour, 1}, {169, time.Hour, 2},
		{10, time.Hour, 1}, {0, time.Hour, 1}, {4, 48 * time.Hour, 2},
		{3, FullGCEvery, 3}, {3, 2 * FullGCEvery, 6},
	} {
		if got := passShare(c.repos, c.period); got != c.want {
			t.Errorf("passShare(%d, %s) = %d, want %d", c.repos, c.period, got, c.want)
		}
	}
}

// TestGCOnceSpreadsTheWeekOldestFirst: a pass gc's only the repos whose
// last full gc the next pass would find a week old (or that never had
// one), oldest first, up to its share; the rest wait their turn and a
// repo gc'd within the week is left alone.
func TestGCOnceSpreadsTheWeekOldestFirst(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	now := time.Now().UTC().Truncate(time.Second)
	last := map[string]time.Time{ // zero: never gc'd
		"wi_a": {},
		"wi_b": now.Add(-8 * 24 * time.Hour),
		"wi_c": now.Add(-24 * time.Hour),
		"wi_d": now.Add(-6 * 24 * time.Hour),
	}
	repos := map[string]string{}
	for id, at := range last {
		repos[id] = ensureRepo(t, mgr, id)
		seedLooseHistory(t, repos[id], 20)
		if !at.IsZero() {
			writeGCMarker(t, repos[id], at)
		}
	}
	// a 48h period: due = five days old; share = ceil(4 × 48h / 168h) = 2
	j := NewJanitor(mgr, 48*time.Hour)
	pass := func() string {
		t.Helper()
		var err error
		logged := captureLog(t, func() { err = j.GCOnce() })
		if err != nil {
			t.Fatalf("GCOnce: %v", err)
		}
		return logged
	}
	gcd := func(id string) bool { return len(looseObjects(t, repos[id])) == 0 }

	logged := pass()
	for id, want := range map[string]bool{"wi_a": true, "wi_b": true, "wi_c": false, "wi_d": false} {
		if gcd(id) != want {
			t.Fatalf("first pass: %s gc'd = %v, want %v (never and 8 days first; 6 days waits for the share; 1 day is not due)\n%s", id, !want, want, logged)
		}
	}
	for _, id := range []string{"wi_c", "wi_d"} {
		if got := gcMarkerTime(t, repos[id]); !got.Equal(last[id]) {
			t.Fatalf("first pass moved %s's marker: %v, want %v", id, got, last[id])
		}
	}
	logged = pass()
	if !gcd("wi_d") || gcd("wi_c") {
		t.Fatalf("second pass: wi_d gc'd %v (want true), wi_c gc'd %v (want false)\n%s", gcd("wi_d"), gcd("wi_c"), logged)
	}
	if logged = pass(); strings.TrimSpace(logged) != "" {
		t.Fatalf("third pass logged %q, want silence (every due repo done)", logged)
	}
}

// slowGitWrapper puts a `git` first on PATH that, for a `git gc` in a
// repo whose path ends in /<slowRepo> and while the returned sentinel
// file exists, starts `sleep 60` as a grandchild — its pid written to the
// returned pid file — and waits on it; every other call is the real git.
func slowGitWrapper(t *testing.T, slowRepo string) (sentinel, pidFile string) {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Skipf("git binary not found: %v", err)
	}
	bin := t.TempDir()
	sentinel = filepath.Join(bin, "slow")
	pidFile = filepath.Join(bin, "sleep.pid")
	script := fmt.Sprintf(`#!/bin/sh
case "$(pwd)" in
*/%s) if [ "$1" = gc ] && [ -e %q ]; then sleep 60 & echo $! > %q; wait; exit 0; fi ;;
esac
exec %q "$@"
`, slowRepo, sentinel, pidFile, realGit)
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sentinel, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return sentinel, pidFile
}

// requireDead waits (bounded) for the process in pidFile to be gone — no
// /proc entry, or a zombie nobody has reaped yet.
func requireDead(t *testing.T, pidFile string) {
	t.Helper()
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("the slow gc never started (no pid file): %v", err)
	}
	pid := strings.TrimSpace(string(raw))
	deadline := time.Now().Add(5 * time.Second)
	for {
		stat, err := os.ReadFile(filepath.Join("/proc", pid, "stat"))
		if err != nil {
			return
		}
		// /proc/<pid>/stat: "pid (comm) S ..." — the state follows the ')'
		if f := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:])); len(f) > 0 && f[0] == "Z" {
			return
		}
		if time.Now().After(deadline) {
			_ = exec.Command("kill", "-9", pid).Run()
			t.Fatalf("the slow gc's grandchild (pid %s) outlived the timeout: the process group was not killed", pid)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestGCOnceTimeoutKillsTheGroupAndTheNextRepoStillRuns: a repo whose gc
// outlives Timeout has its gc's whole process group killed (the
// grandchild too), is logged and skipped — no marker, objects as they
// were — and the same pass goes on to gc the next repo; the next pass
// retries it, and once its gc is quick it is done.
func TestGCOnceTimeoutKillsTheGroupAndTheNextRepoStillRuns(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	slow := ensureRepo(t, mgr, "wi_a_slow")
	seedLooseHistory(t, slow, 20)
	fast := ensureRepo(t, mgr, "wi_b_fast")
	seedLooseHistory(t, fast, 20)
	sentinel, pidFile := slowGitWrapper(t, "wi_a_slow.git")

	j := NewJanitor(mgr, FullGCEvery) // share: the whole tree in one pass
	j.Timeout = time.Second
	start := time.Now()
	var err error
	logged := captureLog(t, func() { err = j.GCOnce() })
	if err != nil {
		t.Fatalf("GCOnce: %v", err)
	}
	if took := time.Since(start); took > 30*time.Second {
		t.Fatalf("the pass took %s: the slow gc was not cut at its 1s timeout", took)
	}
	requireDead(t, pidFile)
	if !strings.Contains(logged, "git janitor: full gc wi_a_slow.git: timed out after 1s and killed; skipped") {
		t.Fatalf("no timeout line for the slow repo: %q", logged)
	}
	if !gcMarkerTime(t, slow).IsZero() || len(looseObjects(t, slow)) == 0 {
		t.Fatalf("the timed-out repo was recorded or packed")
	}
	if _, _, ok := loggedSizes(logged, "wi_b_fast.git"); !ok || len(looseObjects(t, fast)) != 0 || gcMarkerTime(t, fast).IsZero() {
		t.Fatalf("the repo after the timed-out one was not gc'd in the same pass: %q", logged)
	}

	// the next pass retries it (still slow: timed out again)
	if err := os.Remove(pidFile); err != nil {
		t.Fatal(err)
	}
	logged = captureLog(t, func() { err = j.GCOnce() })
	if err != nil || !strings.Contains(logged, "full gc wi_a_slow.git: timed out") {
		t.Fatalf("the next pass did not retry the timed-out repo (%v): %q", err, logged)
	}
	requireDead(t, pidFile)

	// once quick, the retry succeeds
	if err := os.Remove(sentinel); err != nil {
		t.Fatal(err)
	}
	logged = captureLog(t, func() { err = j.GCOnce() })
	if _, _, ok := loggedSizes(logged, "wi_a_slow.git"); err != nil || !ok || len(looseObjects(t, slow)) != 0 || gcMarkerTime(t, slow).IsZero() {
		t.Fatalf("the retry of the once-slow repo did not gc it (%v): %q", err, logged)
	}
	mustGit(t, slow, "fsck", "--strict")
}

// TestGCOnceAFailedRepoWaitsBehindTheOthers: with a share of one repo a
// pass, a repo whose gc timed out goes behind the repos still waiting
// their turn — it never holds the queue's head pass after pass.
func TestGCOnceAFailedRepoWaitsBehindTheOthers(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	ids := []string{"wi_a_slow", "wi_b", "wi_c"}
	for _, id := range ids {
		seedLooseHistory(t, ensureRepo(t, mgr, id), 5)
	}
	slowGitWrapper(t, "wi_a_slow.git")
	j := NewJanitor(mgr, time.Hour) // share = ceil(3 × 1h / 168h) = 1
	j.Timeout = time.Second
	var order []string
	for i := 0; i < 4; i++ {
		logged := captureLog(t, func() {
			if err := j.GCOnce(); err != nil {
				t.Errorf("GCOnce: %v", err)
			}
		})
		m := regexp.MustCompile(`full gc (\S+)\.git: `).FindStringSubmatch(logged)
		if m == nil {
			t.Fatalf("pass %d gc'd nothing: %q", i+1, logged)
		}
		order = append(order, m[1])
	}
	if got, want := strings.Join(order, ","), "wi_a_slow,wi_b,wi_c,wi_a_slow"; got != want {
		t.Fatalf("the passes took %s, want %s (the timed-out repo retried after the others)", got, want)
	}
}

// TestStopKillsAnInFlightGC: Stop during a running gc kills the gc's
// process group and returns once the loop has, recording nothing.
func TestStopKillsAnInFlightGC(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	slow := ensureRepo(t, mgr, "wi_a_slow")
	seedLooseHistory(t, slow, 5)
	_, pidFile := slowGitWrapper(t, "wi_a_slow.git")
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)

	j := NewJanitor(mgr, 20*time.Millisecond)
	j.Start()
	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(pidFile); err == nil {
			break
		}
		if time.Now().After(deadline) {
			j.Stop()
			t.Fatalf("the slow gc never started")
		}
		time.Sleep(20 * time.Millisecond)
	}
	start := time.Now()
	j.Stop()
	if took := time.Since(start); took > 15*time.Second {
		t.Fatalf("Stop took %s with a gc in flight", took)
	}
	requireDead(t, pidFile)
	if !strings.Contains(buf.String(), "full gc wi_a_slow.git: stopped with the server") {
		t.Fatalf("no stop line: %q", buf.String())
	}
	if !gcMarkerTime(t, slow).IsZero() {
		t.Fatalf("a stopped gc recorded a marker")
	}
}

// TestFullGCWithConcurrentPushesLosesNoCommit: pushes through the git
// proxy go on while the repo's full gc runs — before, during and after
// it — and every one is accepted and lands: the bare repo's main is the
// last pushed commit, every pushed commit is in its history, and the repo
// is fsck-clean; the gc itself completed (marker and size line).
func TestFullGCWithConcurrentPushesLosesNoCommit(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	repo := e.mgr.RepoDir(wiID)
	wt := newWorktree(t)
	// A first push big enough that the gc takes a while: its objects are
	// kept loose (receive.unpackLimit lifted for this push only, then
	// back to git's default), so the gc packs and prunes thousands. The
	// receive side's own `gc --auto` is off for the whole test: with that
	// many loose objects a push would start one, and the janitor's gc
	// meeting git's gc lock is refused and retried later
	// (TestGCOnceLeavesGitsOwnGCLockAlone) — here the janitor's gc must
	// be the one that runs.
	mustGit(t, repo, "config", "receive.autogc", "false")
	for i := 0; i < 12000; i++ {
		if err := os.WriteFile(filepath.Join(wt, fmt.Sprintf("seed%05d.txt", i)), []byte(fmt.Sprintf("seed file %d\n%s\n", i, strings.Repeat("x", i%97))), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-q", "-m", "seed")
	mustGit(t, repo, "config", "receive.unpackLimit", "1000000")
	if err := push(t, wt, cred); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	mustGit(t, repo, "config", "--unset", "receive.unpackLimit")
	if n := len(looseObjects(t, repo)); n < 12000 {
		t.Fatalf("the seed push left %d loose objects, want >= 12000", n)
	}

	type pushed struct {
		sha        string
		start, end time.Time
		err        error
		out        string
	}
	var (
		results []pushed
		gcDone  = make(chan struct{})
		first   = make(chan struct{})
		done    = make(chan struct{})
	)
	go func() {
		defer close(done)
		after := 0 // pushes completed after the gc ended
		for i := 0; after < 3 && i < 500; i++ {
			name := fmt.Sprintf("p%03d.txt", i)
			if err := os.WriteFile(filepath.Join(wt, name), []byte(fmt.Sprintf("push %d\n", i)), 0o644); err != nil {
				results = append(results, pushed{err: err})
				return
			}
			out, err := runGit(t, wt, "add", name)
			if err == nil {
				out, err = runGit(t, wt, "commit", "-q", "-m", "push "+name)
			}
			if err != nil {
				results = append(results, pushed{err: err, out: out})
				return
			}
			sha, _ := runGit(t, wt, "rev-parse", "HEAD")
			p := pushed{sha: strings.TrimSpace(sha), start: time.Now()}
			p.out, p.err = runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
			p.end = time.Now()
			results = append(results, p)
			if i == 0 {
				close(first)
			}
			select {
			case <-gcDone:
				after++
			default:
			}
		}
	}()
	select {
	case <-first:
	case <-done:
		t.Fatalf("the pusher stopped before its first push: %+v", results)
	}
	j := NewJanitor(e.mgr, time.Hour)
	var gcErr error
	gcStart := time.Now()
	logged := captureLog(t, func() { gcErr = j.GCOnce() })
	gcEnd := time.Now()
	close(gcDone)
	<-done
	if gcErr != nil {
		t.Fatalf("GCOnce: %v", gcErr)
	}
	if _, _, ok := loggedSizes(logged, wiID+".git"); !ok || gcMarkerTime(t, repo).IsZero() {
		t.Fatalf("the full gc did not complete: %q", logged)
	}
	during := 0
	for _, p := range results {
		if p.err != nil {
			t.Fatalf("push of %s refused while the gc ran: %v\n%s", p.sha, p.err, p.out)
		}
		if p.end.After(gcStart) && p.start.Before(gcEnd) {
			during++
		}
	}
	if during == 0 {
		t.Fatalf("no push overlapped the gc (%s, %d pushes): the test proved nothing", gcEnd.Sub(gcStart), len(results))
	}
	if head := strings.TrimSpace(mustGit(t, repo, "rev-parse", "refs/heads/main")); head != results[len(results)-1].sha {
		t.Fatalf("main = %s, want the last pushed commit %s", head, results[len(results)-1].sha)
	}
	for _, p := range results {
		if _, err := runGit(t, repo, "merge-base", "--is-ancestor", p.sha, "refs/heads/main"); err != nil {
			t.Fatalf("pushed commit %s is not in main's history after the gc", p.sha)
		}
	}
	mustGit(t, repo, "fsck", "--strict")
	t.Logf("gc %s, %d pushes, %d overlapping it", gcEnd.Sub(gcStart).Round(time.Millisecond), len(results), during)
}

// TestGCOnceLeavesGitsOwnGCLockAlone: a repo where git's own gc is
// running (gc.pid naming a live process of this host — what a push's
// receive-side `gc --auto` leaves while it works) is not forced: the
// janitor's gc is refused by git, logged and skipped, nothing recorded,
// and a later pass gc's it once the lock is gone.
func TestGCOnceLeavesGitsOwnGCLockAlone(t *testing.T) {
	requireGitBin(t)
	mgr := newJanitorManager(t)
	repo := ensureRepo(t, mgr, "wi_locked")
	seedLooseHistory(t, repo, 5)
	host, err := os.Hostname()
	if err != nil {
		t.Skipf("hostname: %v", err)
	}
	lock := filepath.Join(repo, "gc.pid")
	if err := os.WriteFile(lock, []byte(fmt.Sprintf("%d %s", os.Getpid(), host)), 0o644); err != nil {
		t.Fatal(err)
	}
	j := NewJanitor(mgr, time.Hour)
	logged := captureLog(t, func() {
		if err := j.GCOnce(); err != nil {
			t.Errorf("GCOnce: %v", err)
		}
	})
	if !strings.Contains(logged, "full gc wi_locked.git: ") || !strings.Contains(logged, "skipped, a later pass retries it") {
		t.Fatalf("the locked repo's refusal was not logged as skipped: %q", logged)
	}
	if !gcMarkerTime(t, repo).IsZero() || len(looseObjects(t, repo)) == 0 {
		t.Fatalf("the janitor forced its gc past git's gc lock")
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	logged = captureLog(t, func() {
		if err := j.GCOnce(); err != nil {
			t.Errorf("GCOnce: %v", err)
		}
	})
	if _, _, ok := loggedSizes(logged, "wi_locked.git"); !ok || gcMarkerTime(t, repo).IsZero() {
		t.Fatalf("the repo was not gc'd once git's lock was gone: %q", logged)
	}
}
