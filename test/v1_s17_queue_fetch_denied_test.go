package test

// v1_s17: the queue-fetch denial signal, driver/envelope edition. A
// auto-on daemon runs on a DEDICATED machine key (a machine user's api
// key, not the bootstrap admin key), claims a wave member whose step holds
// its dispatch open (one long tool call), and
// then mid-run the admin revokes that key (`pf api-keys revoke`). The
// next wave fetch is authorization-denied (aihub 401), and the daemon
// must NOT silently idle and must NOT crash: a typed queue_fetch_denied event
// lands in the durable events log (daemon scope, exactly once per
// healthy→denied episode) and is readable from the held member's
// observe view; the process stays alive, the UDS face keeps answering,
// auto stays on, and the held member is undisturbed.
import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/observe"
	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
)

// daemonEvents reads the daemon's durable events log (every scope).
func daemonEvents(t *testing.T, d *v1Daemon) []protocol.EventEntry {
	t.Helper()
	raw := eventsRaw(t, d.dataDir)
	var out []protocol.EventEntry
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var e protocol.EventEntry
		if json.Unmarshal([]byte(line), &e) == nil {
			out = append(out, e)
		}
	}
	return out
}

// daemonEventCount counts the durable events of one kind (the daemon-scope
// denial signal is wi="", which per-WI event reads never see).
func daemonEventCount(t *testing.T, d *v1Daemon, kind string) int {
	t.Helper()
	n := 0
	for _, e := range daemonEvents(t, d) {
		if e.Kind == kind {
			n++
		}
	}
	return n
}

func TestV1S17AutoPullKeyRevokedQueueFetchDenied(t *testing.T) {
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
		t.Fatalf("api-keys create output undecodable: %q (%v)", raw, err)
	}
	if issued.Token.ID == "" || issued.Plain == "" {
		t.Fatalf("api-keys create incomplete: %q", raw)
	}

	// The wave member: claimed by the drain wave; its step holds for the
	// rest of the test.
	hold := t.TempDir()
	wiA := inst.newWI(t, "s17: drain wave member holds", []map[string]any{holdAction("fix", hold)}, nil)

	d := newV1Daemon(t, inst, optAuto(), optAPIKey(issued.Plain))
	d.start()

	// The wave claims A on its own (5s wave period) and A holds.
	waitHeld(t, hold, 60*time.Second)

	// Determinism guard: the key is still valid, so no denial signal
	// exists yet.
	if n := daemonEventCount(t, d, observe.EvQueueFetchDenied); n != 0 {
		t.Fatalf("pre-revoke denial events: %d", n)
	}

	// Mid-run: the admin revokes the daemon's current api key.
	inst.pf(t, "api-keys", "revoke", issued.Token.ID)

	// The next wave fetch is authorization-denied: the typed denial
	// event lands in the durable events log...
	waitUntil(t, 30*time.Second, "queue_fetch_denied event never landed after revocation", func() bool {
		return daemonEventCount(t, d, observe.EvQueueFetchDenied) == 1
	})
	// ...exactly once per episode: two more denied waves (5s period)
	// must not re-emit.
	time.Sleep(12 * time.Second)
	if n := daemonEventCount(t, d, observe.EvQueueFetchDenied); n != 1 {
		t.Fatalf("denial event count %d after multiple denied waves, want 1 (edge-triggered per episode)", n)
	}

	// The event is a daemon-scope entry (wi="") of the durable events
	// log and carries the pinned payload.
	var gotBody map[string]any
	for _, e := range daemonEvents(t, d) {
		if e.Kind != observe.EvQueueFetchDenied {
			continue
		}
		if e.WI != "" {
			t.Fatalf("queue_fetch_denied must be daemon-scope (wi=\"\"), got wi=%q", e.WI)
		}
		if err := json.Unmarshal(e.Body, &gotBody); err != nil {
			t.Fatalf("queue_fetch_denied payload undecodable: %v", err)
		}
		break
	}
	if gotBody == nil {
		t.Fatalf("queue_fetch_denied not in the durable events log")
	}
	if gotBody["project"] != v1Project || gotBody["class"] != "authorization" {
		t.Fatalf("queue_fetch_denied payload wrong: %v", gotBody)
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
	x := readExecution(t, d.capsuleDir(wiA))
	if x.WorkflowStatus != "running" || x.Steps["fix"] == nil || x.Steps["fix"].Status != "in_progress" {
		t.Fatalf("held member disturbed by the revocation: %+v", x)
	}
	if n := len(spawnJournal(t, d.capsuleDir(wiA))); n != 1 {
		t.Fatalf("held member re-dispatched after the revocation: %d dispatches", n)
	}
}
