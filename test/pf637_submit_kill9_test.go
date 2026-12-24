// carries: packages/execution/src/station/*, packages/execution/src/butler/index.ts, packages/execution/src/tools/start.ts

package test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// claimRecorder fronts AIHub and answers the distinct sessions a ticket was claimed with: a claim is repeated on its own
// session, a second claim brings another.
func claimRecorder(t *testing.T, inst *v1Install) (string, func(wi string) int) {
	t.Helper()
	target, err := url.Parse(inst.url)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	sessions := map[string]map[string]bool{}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) { r.SetURL(target) }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isSessionEndpoint(r) {
			raw, err := io.ReadAll(r.Body)
			var claim struct {
				WI      string `json:"work_item_id"`
				Session string `json:"session_id"`
			}
			if err != nil || json.Unmarshal(raw, &claim) != nil || claim.Session == "" {
				t.Errorf("claim request: %v %s", err, raw)
			}
			r.Body = io.NopCloser(bytes.NewReader(raw))
			mu.Lock()
			if sessions[claim.WI] == nil {
				sessions[claim.WI] = map[string]bool{}
			}
			sessions[claim.WI][claim.Session] = true
			mu.Unlock()
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return server.URL, func(wi string) int {
		mu.Lock()
		defer mu.Unlock()
		return len(sessions[wi])
	}
}

// onlyTicketButlers wants one butler session per ticket and none that serves the project.
func onlyTicketButlers(t *testing.T, d *v1Daemon, wis ...string) {
	t.Helper()
	served := map[string]int{}
	for _, wi := range butlerSessions(t, filepath.Join(d.dataDir, "station")) {
		served[wi]++
	}
	want := map[string]int{}
	for _, wi := range wis {
		want[wi] = 1
	}
	if fmt.Sprint(served) != fmt.Sprint(want) {
		t.Fatalf("butler sessions per ticket: %v, want %v", served, want)
	}
}

// wantOneRun wants the run opened once and walked straight to done.
func wantOneRun(t *testing.T, d *v1Daemon, wi string) {
	t.Helper()
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, submitCapsule(d, wi))), []string{
		"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "done:",
	})
}

// A submission is on disk before pf says accepted, so a host that dies while the ticket waits for a slot runs it after
// the restart with auto-run off and no second submit.
func TestSubmittedTicketSurvivesKill9BeforeClaim(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	hub, claims := claimRecorder(t, inst)
	hold := t.TempDir()
	holder := inst.newWI(t, "pf637: holds the only slot", []map[string]any{holdAction("fix", hold), w222Env("fix"), w222Env("review")}, nil)
	wi := inst.newWI(t, "pf637: submitted, not claimed", envelopeVehicle(), nil)
	for _, id := range []string{holder, wi} {
		prepareSessionPlan(t, inst, id)
		t.Cleanup(func() { killOrphans(id) })
	}
	d := newSessionDaemon(t, inst, optServerURL(hub), optHostConfig(map[string]any{"max_jobs": 1}))
	d.start()
	d.pf(t, "submit", holder)
	waitHeld(t, hold, 60*time.Second)
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") || !strings.Contains(out, "waiting for a free execution slot") {
		t.Fatalf("submit: %s", out)
	}
	if d.status(t).Auto || claims(wi) != 0 || claimIntent(t, d, wi) != "" || inst.wiStatus(t, wi) != "ready" {
		t.Fatalf("want auto-run off and %s unclaimed (%d claims, status %s)", wi, claims(wi), inst.wiStatus(t, wi))
	}
	d.crash()
	if inst.wiStatus(t, wi) != "ready" {
		t.Fatalf("%s left the queue with its host", wi)
	}

	d = restartSameDaemon(t, d, "submitted-restart.log")
	inst.waitWIStatus(t, holder, "done", 180*time.Second)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if claims(holder) != 1 || claims(wi) != 1 {
		t.Fatalf("claims: %d of the holder, %d of the submitted ticket, want one each", claims(holder), claims(wi))
	}
	wantOneRun(t, d, wi)
	onlyTicketButlers(t, d, holder, wi)
}

// A killed host leaves half a clone and the git that was making it. The restart clones again on the same claim, and that
// git failing later takes nothing from the step at work.
func TestClaimedTicketSurvivesKill9DuringTheClone(t *testing.T) { // suite: kill9
	source := filepath.Join(t.TempDir(), "app")
	gitRun(t, "", "init", "-q", "-b", "main", source)
	gitRun(t, source, "commit", "-q", "--allow-empty", "-m", "baseline")
	bare := filepath.Join(t.TempDir(), "app.git")
	gitRun(t, "", "clone", "-q", "--bare", source, bare)
	gitRun(t, bare, "update-server-info")
	var silent atomic.Bool
	silent.Store(true)
	asked := make(chan struct{})
	cut := make(chan struct{})
	var once sync.Once
	files := http.FileServer(http.Dir(filepath.Dir(bare)))
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if silent.Load() {
			once.Do(func() { close(asked) })
			select {
			case <-r.Context().Done():
			case <-cut:
			}
			panic(http.ErrAbortHandler)
		}
		files.ServeHTTP(w, r)
	}))
	t.Cleanup(remote.Close)

	drop := sync.OnceFunc(func() { close(cut) })
	t.Cleanup(drop)

	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "app", URL: remote.URL + "/app.git"}})
	hub, claims := claimRecorder(t, inst)
	wi := inst.newWI(t, "pf637: killed during the clone", nil, nil)
	hold := t.TempDir()
	fix := holdAction("fix", hold)
	fix["run"] = append([]string{"cd repos/app && echo committed > work.txt && git add work.txt && " +
		"git -c user.name=fixture -c user.email=fixture@invalid commit -qm work && echo unpublished > draft.txt"}, fix["run"].([]string)...)
	hostSessionPlan(t, inst, wi, []map[string]any{fix, w222Env("review")})
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst, optServerURL(hub))
	d.start()
	d.pf(t, "submit", wi)
	select {
	case <-asked:
	case <-time.After(60 * time.Second):
		t.Fatal("the clone never reached its remote")
	}
	if claims(wi) != 1 || claimIntent(t, d, wi) == "" {
		t.Fatalf("want the ticket claimed before the kill, got %d claims", claims(wi))
	}
	gits := gitDescendants(d.cmd.Process.Pid)
	t.Cleanup(func() {
		for _, pid := range gits {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	// Not through crash alone: it waits for these.
	if err := d.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	d.crash()
	repos := filepath.Join(submitCapsule(d, wi), "repos")
	if half, err := os.ReadDir(repos); err != nil || len(half) != 1 || boundaryStatus(t, submitCapsule(d, wi)) != "" {
		t.Fatalf("want half a clone and no run: %v %v", half, err)
	}

	silent.Store(false)
	d = restartSameDaemon(t, d, "clone-restart.log")
	waitHeld(t, hold, 60*time.Second)
	if len(gits) == 0 || !slices.ContainsFunc(gits, v26bAlive) {
		t.Fatalf("the killed host's git %v did not outlive it", gits)
	}
	drop()
	waitUntil(t, 30*time.Second, "the old git to give up", func() bool { return !slices.ContainsFunc(gits, v26bAlive) })
	for name, want := range map[string]string{"work.txt": "committed\n", "draft.txt": "unpublished\n"} {
		if raw, err := os.ReadFile(filepath.Join(repos, "app", name)); err != nil || string(raw) != want {
			t.Fatalf("the step's %s after the old git gave up: %q %v", name, raw, err)
		}
	}
	releaseHold(t, hold)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	wantOneRun(t, d, wi)
	onlyTicketButlers(t, d, wi)
	if n := claims(wi); n != 1 {
		t.Fatalf("%d claims, want the one before the kill", n)
	}
}
