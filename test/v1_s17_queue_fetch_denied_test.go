package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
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
	var user struct{ ID string }
	out, err := inst.client.CreateUser(aihubclient.UserCreateRequest{DisplayName: "drain machine", UserType: "machine", Role: "writer"})
	if err != nil || json.Unmarshal(out, &user) != nil || user.ID == "" {
		t.Fatalf("create machine user: %v", err)
	}
	members := []aihubclient.ProjectMember{{UserID: user.ID, Role: "writer"}}
	if _, err := inst.client.PatchProject(v1Project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatalf("grant project membership: %v", err)
	}
	raw, err := inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: user.ID})
	if err != nil {
		t.Fatal(err)
	}
	var issued struct {
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &issued); err != nil {
		t.Fatalf("decode issued key: %v", err)
	}
	if issued.Token.ID == "" || issued.Plain == "" {
		t.Fatal("api-keys create incomplete")
	}

	// The wave member: claimed by the drain wave; its step holds for the
	// rest of the test.
	hold := t.TempDir()
	wiA := inst.newWI(t, "drain wave member holds", nil, nil)

	writePlanExtra(t, inst, wiA, nil, nil, map[string]any{"session_turn": true, "by_step": map[string][]map[string]any{"fix": {holdAction("fix", hold)}}})
	d := newSessionDaemon(t, inst, optAPIKey(issued.Plain))
	path := d.configPath()
	section := map[string]string{"workspace": d.workspace}
	ws, _ := fixtureSection(t, path, section)
	project := ws["project"].(map[string]any)[v1Project].(map[string]any)
	project["butler"] = map[string]any{"auto_start": true}
	if err := fixtureProject(t, path, d.workspace, v1Project, project); err != nil {
		t.Fatal(err)
	}
	d.start()
	t.Cleanup(func() { releaseHold(t, hold); killOrphans(wiA) })

	// No explicit submit: the queue must pick up the ticket.
	waitHeld(t, hold, 60*time.Second)
	checkReadyWake(t, d, []string{wiA})
	if !d.status(t).Auto {
		t.Fatal("project auto_start was not applied")
	}

	// Determinism guard: the key is still valid, so no denial signal
	// exists yet.
	if n := queueDenials(t, d); n != 0 {
		t.Fatalf("pre-revoke denial events: %d", n)
	}

	// Mid-run: the admin revokes the daemon's current api key.
	if _, err := inst.client.RevokeApiKey(issued.Token.ID); err != nil {
		t.Fatalf("revoke machine key: %v", err)
	}

	// Project edits trigger real discovery without waiting for the one-minute timer.
	refresh := func(model string) {
		project["task"] = map[string]any{"models": []string{model}}
		if err := fixtureProject(t, path, d.workspace, v1Project, project); err != nil {
			t.Fatal(err)
		}
		if code, body := w348UDS(t, d.sock, "POST", "/config/reload", nil, ""); code != 200 {
			t.Fatalf("reload project: %d %s", code, body)
		}
	}
	deadline := time.Now().Add(30 * time.Second)
	refresh("pi:first")
	waitUntil(t, time.Until(deadline), "queue_fetch_denied event never landed after revocation", func() bool {
		return queueDenials(t, d) == 1
	})
	// Two more discovery waves in the same episode must not emit another edge.
	refresh("pi:second")
	refresh("pi:third")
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
