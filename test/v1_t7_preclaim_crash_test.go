package test

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// claimHoldProxy fronts aihub: every request is forwarded untouched,
// but the work item's session CLAIM response is captured and held — the
// test releases it only after the doomed daemon is dead. Unlike s17's
// hold-proxy (which never forwards the held call), the claim must LAND
// at aihub: the ambiguous-claim shape is "server heard it, client
// never saw the answer".
type claimHoldProxy struct {
	proxy    *httputil.ReverseProxy
	landed   chan struct{} // closed once the claim response reached the proxy
	landOnce sync.Once
	release  chan struct{} // closed to unblock the held response
	relOnce  sync.Once
	srv      *http.Server
	ln       net.Listener
}

func newClaimHoldProxy(t *testing.T, target string) *claimHoldProxy {
	t.Helper()
	tu, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	p := &claimHoldProxy{
		landed:  make(chan struct{}),
		release: make(chan struct{}),
	}
	p.proxy = &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(tu)
	}}
	// The claim lands at the backend, its answer reaches the proxy, and
	// only then does the test get its kill signal — the response is
	// withheld from the daemon until release.
	p.proxy.ModifyResponse = func(resp *http.Response) error {
		if resp.StatusCode == http.StatusOK && isSessionEndpoint(resp.Request) {
			p.landOnce.Do(func() { close(p.landed) })
			select {
			case <-p.release:
			case <-resp.Request.Context().Done():
			}
		}
		return nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p.ln = ln
	p.srv = &http.Server{Handler: p}
	go func() { _ = p.srv.Serve(ln) }()
	t.Cleanup(func() {
		p.drop()
		_ = ln.Close()
		_ = p.srv.Close()
	})
	return p
}

// isSessionEndpoint reports whether the response belongs to the WI's
// claim endpoint (the path the B1 window straddles).
func isSessionEndpoint(req *http.Request) bool {
	return req != nil && req.Method == http.MethodPost && lastSegment(req.URL.Path) == "claim"
}

func lastSegment(path string) string {
	trimmed := path
	for len(trimmed) > 0 && trimmed[len(trimmed)-1] == '/' {
		trimmed = trimmed[:len(trimmed)-1]
	}
	for i := len(trimmed) - 1; i >= 0; i-- {
		if trimmed[i] == '/' {
			return trimmed[i+1:]
		}
	}
	return trimmed
}

// ServeHTTP forwards everything (the holding happens in ModifyResponse).
func (p *claimHoldProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.proxy.ServeHTTP(w, r)
}

// url answers the proxy's own base URL.
func (p *claimHoldProxy) url() string {
	return "http://" + p.ln.Addr().String()
}

// waitForLanded blocks the test until the claim answer reached the
// proxy (bounded — the claim must happen at all for the window to
// exist).
func (p *claimHoldProxy) waitForLanded(t *testing.T, bound time.Duration) {
	t.Helper()
	select {
	case <-p.landed:
	case <-time.After(bound):
		t.Fatalf("the daemon's claim never reached aihub through the proxy (bound %v)", bound)
	}
}

// drop releases the held response (the doomed daemon is already dead by
// then; the write lands on a closed connection, which is the point).
func (p *claimHoldProxy) drop() {
	p.relOnce.Do(func() { close(p.release) })
}

func claimIntent(t *testing.T, d *v1Daemon, wi string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1CellStateDir(d.dataDir), "capsules", ".claims", wi))
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	var intent struct{ Session string }
	if json.Unmarshal(raw, &intent) != nil || intent.Session == "" {
		t.Fatal("incomplete claim intent")
	}
	return intent.Session
}

func TestPreClaimCrashJournalReplay(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "t7: pre-claim crash, journal replay adopts",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })

	// The proxy fronts the daemon's aihub API face; git pushes are pinned
	// direct by optServerURL.
	proxy := newClaimHoldProxy(t, inst.url)
	d := newSessionDaemon(t, inst, optServerURL(proxy.url()))
	dir := submitSessionPlan(t, d, wi)

	// The ambiguous claim: the claim LANDED server-side, the daemon never
	// saw the answer, and the process is killed in that exact window.
	proxy.waitForLanded(t, 60*time.Second)

	secret := claimIntent(t, d, wi)
	if secret == "" || boundaryStatus(t, dir) != "" {
		t.Fatal("expected durable claim intent before the run opens")
	}

	// The hub must have installed this exact session before the crash.
	waitUntil(t, 15*time.Second, "the claim never landed at aihub", func() bool {
		return inst.sessionOf(t, wi).Fingerprint == api.SessionFingerprint(secret)
	})

	// SIGKILL the doomed daemon mid-claim, then release the held answer
	// (it writes to a dead connection — the point of the shape).
	d.crash()
	proxy.drop()

	if claimIntent(t, d, wi) != secret {
		t.Fatal("claim intent did not survive the crash")
	}
	// The server URL is part of the hub identity, so replay through the same proxy.
	d2 := &v1Daemon{
		hostProc: hostProc{t: t, sock: d.sock, dataDir: d.dataDir, logPath: filepath.Join(t.TempDir(), "daemon2.log")},
		inst:     inst, workspace: d.workspace, machineID: d.machineID, extraArgs: d.extraArgs, serverURL: d.serverURL,
		entry: d.entry, sessionFixture: true, extraEnv: sessionEnvironment(d),
	}
	t.Cleanup(func() { d2.stop() })
	d2.start()
	waitDeadline(t, 60*time.Second, func() string {
		return "restart did not dispatch the journaled start; guard status=" + boundaryStatus(t, dir)
	}, func() bool {
		return len(w159Spawns(t, dir, "fakepi.jsonl")) > 0
	})

	// The adopted session is the JOURNALED one — not a fresh claim: the
	// holder fingerprint never moved.
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != api.SessionFingerprint(secret) {
		t.Fatalf("the adopted start changed the session: %q, want the journaled %q",
			sess.Fingerprint, api.SessionFingerprint(secret))
	}

	// A claim is pending until run.json exists; the held intent lasts until close.
	waitUntil(t, 30*time.Second, "the claiming entry never settled", func() bool {
		return boundaryStatus(t, dir) == "active" && claimIntent(t, d2, wi) == secret
	})

	// The adopted derivation finished the work item — no blocked
	// compensation, no second session.
	inst.waitWIStatus(t, wi, "done", 180*time.Second)

	spawns := w159Spawns(t, dir, "fakepi.jsonl")
	ledger := boundaryLedger(t, dir)
	if len(spawns) != 2 || len(ledger) != 7 || ledger[0].Kind != "run.opened" || ledger[6].Action != "done" || spawns[0]["handle"] == spawns[1]["handle"] {
		t.Fatalf("expected a single pass, got %d dispatches and %+v", len(spawns), ledger)
	}
	for i, step := range []string{"fix", "review"} {
		start, end := ledger[1+3*i], ledger[2+3*i]
		if start.Kind != "step.started" || start.Step != step || start.Session == "" || end.Kind != "step.handed_off" || end.Session != start.Session ||
			spawns[i]["handle"] != start.Session || spawns[i]["resume"] != false || spawns[i]["spawn_n"] != float64(2*i+1) {
			t.Fatalf("expected a fresh %s at round %d: %+v", step, 2*i+1, ledger)
		}
	}
	if claimIntent(t, d2, wi) != "" {
		t.Fatal("claim intent remained after terminal close")
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
}
