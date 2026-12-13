package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/observe"
)

// Individual AUTH-401 responses are not a queue health transition. The
// station log must keep one durable signal and the hub event must identify
// the project without attributing the denial to a ticket.
func queueDenials(t *testing.T, d *v1Daemon) int {
	t.Helper()
	n := 0
	for _, e := range recoveryEvents(t, d, "hub/default") {
		if e.Kind != observe.EvQueueFetchDenied {
			continue
		}
		if e.Data.WI != "" || e.Data.Project != v1Project || e.Data.Class != "authorization" {
			t.Fatalf("queue_fetch_denied payload wrong: %+v", e.Data)
		}
		n++
	}
	return n
}

func TestAutoPullKeyRevokedQueueFetchDenied(t *testing.T) {
	inst := newV1Install(t)

	// The daemon's machine identity: a dedicated machine user + key, so
	// "admin revokes the daemon's current api-key" is semantically exact
	// (revoking the bootstrap admin key would strand the test's own
	// admin face).
	out := inst.pf(t, "users", "create", "--display-name", "s17 drain machine", "--user-type", "machine")
	// "created user <id> (machine, writer)"
	ufields := strings.Fields(out)
	if len(ufields) < 3 || ufields[0] != "created" || ufields[1] != "user" {
		t.Fatalf("users create output undecodable: %q", out)
	}
	uid := ufields[2]
	inst.pf(t, "projects", "members", "add", v1Project, "--user", uid, "--role", "writer")
	raw := inst.pf(t, "api-keys", "create", "--user", uid)
	var issued struct {
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
		Plain string `json:"plain"`
	}
	if err := json.NewDecoder(strings.NewReader(raw)).Decode(&issued); err != nil {
		t.Fatalf("api-keys create output undecodable: %v", err)
	}
	if issued.Token.ID == "" || issued.Plain == "" {
		t.Fatal("api-keys create incomplete")
	}

	// The wave member: claimed by the drain wave; its step holds for the
	// rest of the test.
	hold := t.TempDir()
	wiA := inst.newWI(t, "drain wave member holds", nil, nil)

	writePlanExtra(t, inst, wiA, nil, nil, map[string]any{"session_turn": true, "by_step": map[string][]map[string]any{"fix": {holdAction("fix", hold)}}})
	d := newSessionDaemon(t, inst)
	optAuto()(d)
	optAPIKey(issued.Plain)(d)
	d.start()
	t.Cleanup(func() { releaseHold(t, hold); killOrphans(wiA) })

	// No explicit submit: the queue must pick up the ticket.
	waitHeld(t, hold, 60*time.Second)

	// Determinism guard: the key is still valid, so no denial signal
	// exists yet.
	if n := queueDenials(t, d); n != 0 {
		t.Fatalf("pre-revoke denial events: %d", n)
	}

	// Mid-run: the admin revokes the daemon's current api key.
	inst.pf(t, "api-keys", "revoke", issued.Token.ID)

	waitUntil(t, 30*time.Second, "queue_fetch_denied event never landed after revocation", func() bool {
		return queueDenials(t, d) == 1
	})
	// ...exactly once per episode: two more denied waves (5s period)
	// must not re-emit.
	time.Sleep(12 * time.Second)
	if n := queueDenials(t, d); n != 1 {
		t.Fatalf("denial event count %d after multiple denied waves, want 1 (edge-triggered per episode)", n)
	}

	log, err := os.ReadFile(d.logPath)
	if err != nil || strings.Count(string(log), observe.EvQueueFetchDenied) != 1 {
		t.Fatalf("want exactly one durable denial signal: %v", err)
	}

	// 不崩: the process is alive, the UDS face still answers, auto
	// is still on.
	st := d.status(t)
	if !st.Auto {
		t.Fatalf("daemon left auto mode after key revocation: %+v", st)
	}
	if d.exitedWithin(0) {
		t.Fatalf("daemon exited after key revocation (log tail: %s)", d.logTail())
	}

	// The held member is undisturbed: its first dispatch still runs fix.
	dir := filepath.Join(v1CellStateDir(d.dataDir), "capsules", wiA)
	x := recoveryRunAt(dir)
	if x.Status != "active" || x.Step != "fix" || x.Round != 1 || x.Session == "" {
		t.Fatalf("held member disturbed by the revocation: %+v", x)
	}
	if n := len(recoveryBirths(t, dir)); n != 1 {
		t.Fatalf("held member re-dispatched after the revocation: %d dispatches", n)
	}
}
