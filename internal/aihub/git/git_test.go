package git

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
)

type gitEnv struct {
	db       *core.DB
	owners   *core.OwnerManager
	sessions *core.SessionManager
	admin    *core.AdminManager
	wis      *core.WIManager
	mgr      *Manager
	ts       *httptest.Server
	userID   string
}

func newGitEnv(t *testing.T) *gitEnv {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skipf("git binary not found: %v", err)
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skipf("bash not found: %v", err)
	}
	dataDir := t.TempDir()
	db, err := core.Open(dataDir)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	env := &gitEnv{
		db:       db,
		owners:   core.NewOwnerManager(db),
		sessions: core.NewSessionManager(db),
		admin:    core.NewAdminManager(db),
		wis:      core.NewWIManager(db),
	}
	u, err := env.admin.CreateUser("root", "root@example.com", "admin", "human")
	if err != nil {
		t.Fatalf("user: %v", err)
	}
	env.userID = u.ID
	if _, err := env.admin.CreateProject(core.CreateProjectRequest{Name: "alpha"}, u.ID); err != nil {
		t.Fatalf("project: %v", err)
	}
	mgr, err := NewManager(dataDir, env.owners)
	if err != nil {
		t.Fatalf("git manager: %v", err)
	}
	env.mgr = mgr
	mux := http.NewServeMux()
	mux.Handle("/git/", http.HandlerFunc(mgr.HandleGit))
	env.ts = httptest.NewServer(mux)
	t.Cleanup(env.ts.Close)
	return env
}

// bundleNameTest: a ticket without a bundle is not claimable.
var bundleNameTest = "git-chain-bundle"

// claimWI claims a new work item, installs its bare repo and answers its id and
// the session secret, which is the push password.
func (e *gitEnv) claimWI(t *testing.T) (wiID, secret string) {
	t.Helper()
	wi, _, err := e.wis.CreateIdempotent(core.CreateRequest{
		Project: "alpha", Goal: "git chain test", Reporter: e.userID,
		BundleName: &bundleNameTest,
	})
	if err != nil {
		t.Fatalf("create wi: %v", err)
	}
	if _, err := e.wis.Transition(wi.ID, e.userID, api.TransitionRequest{From: api.StatusDraft, To: api.StatusReady}); err != nil {
		t.Fatalf("ready: %v", err)
	}
	secret = "git-session-secret-" + wi.ID
	if _, err := e.sessions.Claim(wi.ID, api.SessionClaimRequest{
		SessionID: secret, MachineID: "m1",
	}, e.userID); err != nil {
		t.Fatalf("session claim: %v", err)
	}
	if err := e.mgr.EnsureBare(wi.ID); err != nil {
		t.Fatalf("ensure bare: %v", err)
	}
	return wi.ID, secret
}

// credURL embeds the credential as pf does.
func (e *gitEnv) credURL(wiID, secret string) string {
	base := fmt.Sprintf("%s/git/%s.git", e.ts.URL, wiID)
	return strings.Replace(base, "http://", "http://"+wiID+":"+secret+"@", 1)
}

func runGit(t *testing.T, dir string, args ...string) (string, error) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return out.String(), err
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := runGit(t, dir, args...)
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func newWorktree(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "wt")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	mustGit(t, dir, "init", "-b", "main", ".")
	mustGit(t, dir, "config", "user.email", "test@example.com")
	mustGit(t, dir, "config", "user.name", "test")
	return dir
}

func push(t *testing.T, dir, remote string) error {
	t.Helper()
	_, err := runGit(t, dir, "push", remote, "HEAD:refs/heads/main")
	return err
}

func TestLegalPushAndClone(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)

	wt := newWorktree(t)
	mustGit(t, wt, "clone", cred, filepath.Join(wt, "clone"))
	clone := filepath.Join(wt, "clone")

	commitPlain(t, clone, "capsule.txt", "step one\n")
	if err := push(t, clone, cred); err != nil {
		t.Fatalf("first push failed: %v", err)
	}
	commitPlain(t, clone, "step two.txt", "step two\n")
	if err := push(t, clone, cred); err != nil {
		t.Fatalf("second push failed: %v", err)
	}

	second := filepath.Join(wt, "second")
	mustGit(t, wt, "clone", cred, second)
	if data, err := os.ReadFile(filepath.Join(second, "step two.txt")); err != nil || string(data) != "step two\n" {
		t.Fatalf("fresh clone missing content: %v %q", err, data)
	}
	hook := filepath.Join(e.mgr.RepoDir(wiID), "hooks", "pre-receive")
	info, err := os.Stat(hook)
	if err != nil || info.Mode()&0o111 == 0 {
		t.Fatalf("pre-receive hook missing or not executable: %v", err)
	}
}

func TestNonFastForwardRejected(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "a.txt", "one\n")
	if err := push(t, wt, cred); err != nil {
		t.Fatalf("base push: %v", err)
	}
	mustGit(t, wt, "commit", "--amend", "-m", "a.txt rewritten")
	err := push(t, wt, cred)
	if err == nil {
		t.Fatalf("non-FF push accepted")
	}
	out, _ := runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if !strings.Contains(out, "non-fast-forward") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

func TestRefDeletionRejected(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "a.txt", "one\n")
	if err := push(t, wt, cred); err != nil {
		t.Fatalf("base push: %v", err)
	}
	out, err := runGit(t, wt, "push", cred, ":refs/heads/main")
	if err == nil {
		t.Fatalf("ref deletion accepted")
	}
	if !strings.Contains(out, "ref deletion") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

func TestGitlinkRejected(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "a.txt", "one\n")
	if err := push(t, wt, cred); err != nil {
		t.Fatalf("base push: %v", err)
	}
	// A gitlink needs no object.
	mustGit(t, wt, "update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendored-thing")
	commitPlain(t, wt, "marker.txt", "two\n")
	// commitPlain's add -A dropped the gitlink entry.
	mustGit(t, wt, "update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendored-thing")
	mustGit(t, wt, "commit", "--amend", "--no-edit")
	out, err := runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("gitlink push accepted: %s", out)
	}
	if !strings.Contains(out, "gitlink") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

// A repo created by an earlier hub build keeps that build's hook on disk, and
// the running build's rules must reach the work items already running.
func TestProxyRefreshesAStaleHook(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	hook := filepath.Join(e.mgr.RepoDir(wiID), "hooks", "pre-receive")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\necho 'stale hook' >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	e.mgr.mu.Lock()
	e.mgr.known = map[string]bool{} // a restarted hub process
	e.mgr.mu.Unlock()
	wt := newWorktree(t)
	commitPlain(t, wt, "a.txt", "one\n")
	if out, err := runGit(t, wt, "push", e.credURL(wiID, secret), "HEAD:refs/heads/main"); err != nil {
		t.Fatalf("push against a repo with a stale hook failed: %v (%s)", err, out)
	}
}

func TestBlobOverLimitRejected(t *testing.T) {
	e := newGitEnv(t)
	// Small, so the test stays fast; the hook reads it via the env the proxy
	// sets.
	e.mgr.MaxBlobBytes = 512
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	if err := os.WriteFile(filepath.Join(wt, "big.bin"), bytes.Repeat([]byte{0}, 2048), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-m", "big")
	out, err := runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("oversized blob accepted: %s", out)
	}
	if !strings.Contains(out, "blob exceeds") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

func TestSessionPushAuthFencing(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)

	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "a.txt", "one\n")
	if err := push(t, wt, cred); err != nil {
		t.Fatalf("push with the live session secret failed: %v", err)
	}

	commitPlain(t, wt, "b.txt", "two\n")
	out, err := runGit(t, wt, "push", e.credURL(wiID, "99999999888888887777777766666666"), "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("push with a wrong session secret accepted: %s", out)
	}
	if !strings.Contains(out, "401") && !strings.Contains(out, "Authentication") {
		t.Fatalf("wrong rejection for a wrong secret: %s", out)
	}

	if err := e.sessions.Pause(wiID, secret, false, "daemon shutdown", e.userID); err != nil {
		t.Fatalf("session pause: %v", err)
	}
	commitPlain(t, wt, "c.txt", "three\n")
	out, err = runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("push while paused accepted: %s", out)
	}
	if !strings.Contains(out, "403") {
		t.Fatalf("paused push must be a 403, got: %s", out)
	}

	newSecret := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if err := e.sessions.ForceEndGuarded(wiID, "machine lost", e.userID, core.ForceEndGuard{}); err != nil {
		t.Fatalf("force-end: %v", err)
	}
	if _, err := e.sessions.Claim(wiID, api.SessionClaimRequest{
		SessionID: newSecret, MachineID: "m2",
	}, e.userID); err != nil {
		t.Fatalf("re-claim after force-end: %v", err)
	}
	out, err = runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("push with the SUPERSEDED session secret accepted: %s", out)
	}
	if !strings.Contains(out, "401") && !strings.Contains(out, "Authentication") {
		t.Fatalf("wrong rejection for the superseded secret: %s", out)
	}
	if out, err := runGit(t, t.TempDir(), "clone", cred, filepath.Join(t.TempDir(), "x")); err == nil {
		t.Fatalf("clone with the superseded session secret accepted: %s", out)
	}
	if err := push(t, wt, e.credURL(wiID, newSecret)); err != nil {
		t.Fatalf("push with the new session secret failed: %v", err)
	}
}

func commitPlain(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, dir, "add", "-A")
	mustGit(t, dir, "commit", "-m", "task work: "+name)
}

func TestTaskCarrierRefAccepted(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "code.txt", "task repo work\n")
	out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src")
	if err != nil {
		t.Fatalf("task-carrier push rejected: %s", out)
	}
	mustGit(t, wt, "update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendored-thing")
	mustGit(t, wt, "commit", "-m", "task work with submodule")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("carrier push with a gitlink rejected: %s", out)
	}
	out = mustGit(t, wt, "ls-remote", cred, "refs/pf-task/demo-src")
	if !strings.Contains(out, "refs/pf-task/demo-src") {
		t.Fatalf("carrier ref missing after push: %s", out)
	}
	wt2 := newWorktree(t)
	mustGit(t, wt2, "remote", "add", "hub", cred)
	mustGit(t, wt2, "fetch", "--quiet", "hub", "refs/pf-task/demo-src")
	sha := strings.TrimSpace(mustGit(t, wt, "rev-parse", "HEAD"))
	if got := strings.TrimSpace(mustGit(t, wt2, "rev-parse", "FETCH_HEAD")); got != sha {
		t.Fatalf("fetched carrier head %q, want %q", got, sha)
	}
}

func TestTaskCarrierRefRewindAcceptedDeletionFenced(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "code.txt", "one\n")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("base carrier push: %s", out)
	}
	// The rewritten tree must really diverge: an amend within the second would
	// reproduce the same commit id and push as up to date.
	if err := os.WriteFile(filepath.Join(wt, "rewrite.txt"), []byte("divergent\n"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "--amend", "--no-edit")
	rewritten := strings.TrimSpace(mustGit(t, wt, "rev-parse", "HEAD"))
	if out, err := runGit(t, wt, "push", cred, "+HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("non-fast-forward carrier push rejected: %s", out)
	}
	if got := strings.TrimSpace(mustGit(t, wt, "ls-remote", cred, "refs/pf-task/demo-src")); !strings.Contains(got, rewritten) {
		t.Fatalf("carrier did not move to the rewritten head %s: %s", rewritten, got)
	}
	if out, err := runGit(t, wt, "push", cred, ":refs/pf-task/demo-src"); err == nil {
		t.Fatalf("carrier ref deletion accepted: %s", out)
	} else if !strings.Contains(out, "deletion") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

// The carrier refs take the task repo's upstream history on their first push, so
// an upstream file above the chain limit must not make the repo uncarriable.
func TestTaskCarrierBlobLimit(t *testing.T) {
	e := newGitEnv(t)
	if e.mgr.MaxBlobBytes != capsule.MaxBlobBytes || e.mgr.MaxTaskBlobBytes != capsule.MaxTaskBlobBytes {
		t.Fatalf("manager limits = %d/%d, want the capsule defaults", e.mgr.MaxBlobBytes, e.mgr.MaxTaskBlobBytes)
	}
	if capsule.MaxTaskBlobBytes <= capsule.MaxBlobBytes {
		t.Fatalf("carrier limit %d must exceed the chain limit %d", capsule.MaxTaskBlobBytes, capsule.MaxBlobBytes)
	}
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	if err := os.WriteFile(filepath.Join(wt, "asset.mp4"), bytes.Repeat([]byte{7}, capsule.MaxBlobBytes+1), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-m", "upstream asset")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("carrier push of a blob under the carrier limit rejected: %s", out)
	}
	out, err := runGit(t, wt, "push", cred, "HEAD:refs/heads/main")
	if err == nil {
		t.Fatalf("chain push of a blob over the chain limit accepted: %s", out)
	}
	if !strings.Contains(out, fmt.Sprintf("blob exceeds the %d-byte limit", capsule.MaxBlobBytes)) {
		t.Fatalf("wrong rejection: %s", out)
	}
}

func TestTaskCarrierBlobOverCarrierLimitRejected(t *testing.T) {
	e := newGitEnv(t)
	e.mgr.MaxBlobBytes = 512
	e.mgr.MaxTaskBlobBytes = 4096
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	if err := os.WriteFile(filepath.Join(wt, "mid.bin"), bytes.Repeat([]byte{1}, 2048), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-m", "mid")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("carrier push under the carrier limit rejected: %s", out)
	}
	if err := os.WriteFile(filepath.Join(wt, "big.bin"), bytes.Repeat([]byte{2}, 8192), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-m", "big")
	out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src")
	if err == nil {
		t.Fatalf("carrier push over the carrier limit accepted: %s", out)
	}
	if !strings.Contains(out, "blob exceeds the 4096-byte limit") {
		t.Fatalf("wrong rejection: %s", out)
	}
}

func TestTaskWIPRefScratch(t *testing.T) {
	e := newGitEnv(t)
	e.mgr.MaxBlobBytes = 512
	e.mgr.MaxTaskBlobBytes = 4096
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	commitPlain(t, wt, "code.txt", "base\n")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-task/demo-src"); err != nil {
		t.Fatalf("carrier push: %s", out)
	}
	if err := os.WriteFile(filepath.Join(wt, "mid.bin"), bytes.Repeat([]byte{1}, 2048), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "update-index", "--add", "--cacheinfo", "160000,0123456789012345678901234567890123456789,vendored-thing")
	mustGit(t, wt, "commit", "-m", "pf-wip")
	if out, err := runGit(t, wt, "push", cred, "HEAD:refs/pf-wip/demo-src"); err != nil {
		t.Fatalf("WIP push rejected: %s", out)
	}
	mustGit(t, wt, "reset", "-q", "--hard", "HEAD~1")
	commitPlain(t, wt, "other.txt", "another snapshot\n")
	if out, err := runGit(t, wt, "push", cred, "+HEAD:refs/pf-wip/demo-src"); err != nil {
		t.Fatalf("non-fast-forward WIP replacement rejected: %s", out)
	}
	if err := os.WriteFile(filepath.Join(wt, "big.bin"), bytes.Repeat([]byte{2}, 8192), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, wt, "add", "-A")
	mustGit(t, wt, "commit", "-m", "big")
	if out, err := runGit(t, wt, "push", cred, "+HEAD:refs/pf-wip/demo-src"); err == nil {
		t.Fatalf("WIP push over the carrier limit accepted: %s", out)
	} else if !strings.Contains(out, "blob exceeds the 4096-byte limit") {
		t.Fatalf("wrong rejection: %s", out)
	}
	if out, err := runGit(t, wt, "push", cred, ":refs/pf-wip/demo-src"); err != nil {
		t.Fatalf("WIP ref deletion rejected: %s", out)
	}
	if out := mustGit(t, wt, "ls-remote", cred, "refs/pf-wip/demo-src"); strings.TrimSpace(out) != "" {
		t.Fatalf("WIP ref still advertised after deletion: %s", out)
	}
	if out, err := runGit(t, wt, "push", cred, ":refs/pf-task/demo-src"); err == nil {
		t.Fatalf("carrier ref deletion accepted: %s", out)
	}
}

func (e *gitEnv) gitPost(t *testing.T, wiID, secret, endpoint string, hdr map[string]string, body func(io.Writer) error) (int, string) {
	t.Helper()
	u, err := url.Parse(e.ts.URL)
	if err != nil {
		t.Fatalf("parse ts url: %v", err)
	}
	conn, err := net.Dial("tcp", u.Host)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	cred := base64.StdEncoding.EncodeToString([]byte(wiID + ":" + secret))
	var head strings.Builder
	fmt.Fprintf(&head, "POST /git/%s.git/%s HTTP/1.1\r\nHost: %s\r\nAuthorization: Basic %s\r\n", wiID, endpoint, u.Host, cred)
	for k, v := range hdr {
		fmt.Fprintf(&head, "%s: %s\r\n", k, v)
	}
	head.WriteString("Connection: close\r\n\r\n")
	if _, err := io.WriteString(conn, head.String()); err != nil {
		t.Fatalf("write headers: %v", err)
	}
	if body != nil {
		if err := body(conn); err != nil {
			t.Fatalf("write body: %v", err)
		}
	}
	raw, rerr := io.ReadAll(io.LimitReader(conn, 64<<10))
	if rerr != nil {
		return 0, rerr.Error()
	}
	text := string(raw)
	if !strings.HasPrefix(text, "HTTP/") {
		return 0, text
	}
	fields := strings.Fields(strings.SplitN(text, "\r\n", 2)[0])
	code, _ := strconv.Atoi(fields[1])
	return code, text
}

func (e *gitEnv) bareCommitCount(t *testing.T, wiID string) int {
	t.Helper()
	out, err := runGit(t, e.mgr.RepoDir(wiID), "rev-list", "--count", "refs/heads/main")
	if err != nil {
		if strings.Contains(err.Error(), "unknown revision") || strings.Contains(out, "unknown revision") {
			return 0
		}
		t.Fatalf("rev-list: %v (%s)", err, out)
	}
	n, _ := strconv.Atoi(strings.TrimSpace(out))
	return n
}

func (e *gitEnv) noQuarantine(t *testing.T, wiID string) {
	t.Helper()
	objects := filepath.Join(e.mgr.RepoDir(wiID), "objects")
	for _, pat := range []string{"incoming-*", "tmp_*"} {
		if hits, _ := filepath.Glob(filepath.Join(objects, pat)); len(hits) != 0 {
			t.Fatalf("residue %s under %s: %v", pat, objects, hits)
		}
	}
}

func TestGitBodyCapDefaultAndManagerField(t *testing.T) {
	e := newGitEnv(t)
	if e.mgr.MaxGitRequestBodyBytes != capsule.MaxGitRequestBodyBytes {
		t.Fatalf("MaxGitRequestBodyBytes = %d, want the capsule default %d", e.mgr.MaxGitRequestBodyBytes, capsule.MaxGitRequestBodyBytes)
	}
	if capsule.MaxGitRequestBodyBytes != int64(1)<<30 {
		t.Fatalf("the capsule cap = %d, want the 1GiB owner ruling", capsule.MaxGitRequestBodyBytes)
	}
}

func TestOverCapDeclaredReceivePackRefused(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	const cap = capsule.MaxGitRequestBodyBytes
	code, body := e.gitPost(t, wiID, secret, "git-receive-pack",
		map[string]string{
			"Content-Type":   "application/x-git-receive-pack-request",
			"Content-Length": strconv.FormatInt(cap+1, 10),
		}, nil) // the body is deliberately never sent
	if code < 400 || code > 499 {
		t.Fatalf("over-cap receive-pack answered %d, want 4xx before the body is read: %s", code, body)
	}
	if !strings.Contains(body, api.ErrGitBadRequest) {
		t.Fatalf("wrong envelope: %s", body)
	}
	if n := e.bareCommitCount(t, wiID); n != 0 {
		t.Fatalf("the refused push moved refs (main has %d commits)", n)
	}
	e.noQuarantine(t, wiID)
}

func TestOverCapDeclaredUploadPackRefused(t *testing.T) {
	e := newGitEnv(t)
	wiID, secret := e.claimWI(t)
	const cap = capsule.MaxGitRequestBodyBytes
	code, body := e.gitPost(t, wiID, secret, "git-upload-pack",
		map[string]string{
			"Content-Type":   "application/x-git-upload-pack-request",
			"Content-Length": strconv.FormatInt(cap+1, 10),
		}, nil)
	if code < 400 || code > 499 {
		t.Fatalf("over-cap upload-pack answered %d, want 4xx before the body is read: %s", code, body)
	}
	if !strings.Contains(body, api.ErrGitBadRequest) {
		t.Fatalf("wrong envelope: %s", body)
	}
	e.noQuarantine(t, wiID)
}

// The over-cap tail is sent only AFTER the CGI had time to write its response
// headers, which git http-backend does BEFORE it reads stdin: a status line that
// arrives before the tail is itself the failure.
func TestOverCapChunkedBodyRefused(t *testing.T) {
	e := newGitEnv(t)
	e.mgr.MaxGitRequestBodyBytes = 1024
	wiID, secret := e.claimWI(t)
	chunked := func(w io.Writer) error {
		// The first chunk fills the cap exactly.
		if _, err := fmt.Fprintf(w, "400\r\n%s\r\n", strings.Repeat("x", 1024)); err != nil {
			return err
		}
		// Give the CGI time to write its response headers. Anything the proxy
		// forwards in this window came before the verdict.
		c, ok := w.(net.Conn)
		if !ok {
			t.Fatal("chunked body writer got no net.Conn")
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		var early [512]byte
		n, _ := c.Read(early[:])
		_ = c.SetReadDeadline(time.Time{})
		if n > 0 {
			return fmt.Errorf("the proxy answered before the over-cap tail was sent: %q", early[:n])
		}
		// One byte past the cap decides; the rest is chunked framing.
		_, err := io.WriteString(w, "1\r\ny\r\n0\r\n\r\n")
		return err
	}
	code, body := e.gitPost(t, wiID, secret, "git-receive-pack",
		map[string]string{"Content-Type": "application/x-git-receive-pack-request", "Transfer-Encoding": "chunked"}, chunked)
	if code < 400 || code > 499 {
		t.Fatalf("over-cap chunked receive-pack answered %d, want 4xx: %s", code, body)
	}
	if !strings.Contains(body, "exceeds the 1024-byte limit") {
		t.Fatalf("wrong refusal body: %s", body)
	}
	if n := e.bareCommitCount(t, wiID); n != 0 {
		t.Fatalf("the refused chunked push moved refs (main has %d commits)", n)
	}
	e.noQuarantine(t, wiID)
}

func TestUnderCapPushStillSucceeds(t *testing.T) {
	e := newGitEnv(t)
	e.mgr.MaxGitRequestBodyBytes = 64 << 10
	wiID, secret := e.claimWI(t)
	cred := e.credURL(wiID, secret)
	wt := newWorktree(t)
	for i := 0; i < 3; i++ {
		commitPlain(t, wt, fmt.Sprintf("f%d.txt", i), strings.Repeat("legit\n", 100))
		if err := push(t, wt, cred); err != nil {
			t.Fatalf("legit push under the cap rejected: %v", err)
		}
	}
	if n := e.bareCommitCount(t, wiID); n != 3 {
		t.Fatalf("bare main carries %d commits, want 3", n)
	}
}

func TestCGIHeaderEnvDropsCredentials(t *testing.T) {
	h := http.Header{}
	h.Set("Authorization", "Basic d2k6c2VjcmV0")
	h.Set("Proxy-Authorization", "Basic eA==")
	h.Set("Cookie", "s=1")
	h.Set("Accept", "application/x-git-upload-pack-result")
	h.Set("Git-Protocol", "version=2")
	env := strings.Join(cgiHeaderEnv(h), "\n")
	for _, banned := range []string{"HTTP_AUTHORIZATION", "HTTP_PROXY_AUTHORIZATION", "HTTP_COOKIE", "HTTP_GIT_PROTOCOL", "d2k6c2VjcmV0"} {
		if strings.Contains(env, banned) {
			t.Errorf("CGI env carries %s:\n%s", banned, env)
		}
	}
	if !strings.Contains(env, "HTTP_ACCEPT=application/x-git-upload-pack-result") {
		t.Errorf("CGI env lost HTTP_ACCEPT:\n%s", env)
	}
}
