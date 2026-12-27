package core

// session_machine_test.go — claim and attach record the machine id the
// caller names unless another operator owns its row: that is refused
// AUTH-403 inside the claim/attach transaction with nothing written. A
// machine without a row or an operator yet is recorded by its name, so its
// first heartbeat makes it the holder; admins follow the same rule.
//
// The file is self-contained against the pre-change tree, so the
// external oracle can run it red on the base and green on the branch.

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// w74mEventMachine reads the machine_id of the work item's latest
// session_claimed/session_attached event payload.
func w74mEventMachine(t *testing.T, env *testEnv, wiID, event string) string {
	t.Helper()
	var payload string
	if err := env.DB.QueryRow(`SELECT payload FROM wi_events
		WHERE work_item_id=?1 AND event_type=?2 ORDER BY rowid DESC LIMIT 1`, wiID, event).Scan(&payload); err != nil {
		t.Fatalf("event %s of %s: %v", event, wiID, err)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		t.Fatalf("payload of %s: %v", event, err)
	}
	machine, _ := m["machine_id"].(string)
	return machine
}

func TestClaimRecordsOnlyCallerOwnedMachine(t *testing.T) {
	env, m := sessionEnv(t)
	secret := func(b byte) string { return strings.Repeat(string(rune('a'+b)), 32) }

	// A caller-owned row is recorded, on the row and the event.
	registerMachine(t, env, "m-own", env.UserID, "pk-own")
	id := mustCreateExecWI(t, env, "machine ownership caller-owned", nil, "")
	claim, err := m.Claim(id, api.SessionClaimRequest{SessionID: secret(1), MachineID: "m-own"}, env.UserID)
	if err != nil {
		t.Fatalf("caller-owned claim: %v", err)
	}
	if claim.MachineID != "m-own" {
		t.Fatalf("claim recorded %q, want m-own", claim.MachineID)
	}
	if _, _, _, machine, _, _ := rowSession(t, env, id); machine == nil || *machine != "m-own" {
		t.Fatalf("session_machine = %v, want m-own", machine)
	}
	if got := w74mEventMachine(t, env, id, "session_claimed"); got != "m-own" {
		t.Fatalf("session_claimed event machine_id = %q, want m-own", got)
	}

	// Another operator's row is refused AUTH-403 with nothing written —
	// for a plain caller and for a global admin alike (each names the
	// OTHER user's machine).
	registerMachine(t, env, "m-foreign", env.UserID, "pk-foreign")
	registerMachine(t, env, "m-foreign2", env.UserIDB, "pk-foreign2")
	// no primary machine: the ownership check, not the executor's hold, answers
	if _, err := env.DB.Exec(`UPDATE users SET primary_machine_id=NULL`); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		caller, machine string
	}{
		{"caller", "m-foreign"}, // the writer names the admin's machine
		{"admin", "m-foreign2"}, // the admin names the writer's machine
	} {
		caller, who := tc.caller, env.UserIDB
		if caller == "admin" {
			who = env.UserID
		}
		foreign := mustCreateExecWI(t, env, "machine ownership foreign "+caller, nil, "")
		var events int
		if err := env.DB.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1`, foreign).Scan(&events); err != nil {
			t.Fatalf("count events: %v", err)
		}
		_, err := m.Claim(foreign, api.SessionClaimRequest{SessionID: secret(2), MachineID: tc.machine}, who)
		if !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("%s foreign-machine claim: %v, want %s", caller, err, api.ErrAuthForbidden)
		}
		if status, hash, _, _, _, _ := rowSession(t, env, foreign); status != api.StatusReady || hash != nil {
			t.Fatalf("%s rejected claim wrote the row: status=%s hash=%v", caller, status, hash)
		}
		var after int
		if err := env.DB.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1`, foreign).Scan(&after); err != nil || after != events {
			t.Fatalf("%s rejected claim wrote events: %d -> %d", caller, events, after)
		}
	}

	// An absent row and an operator-less row record the name given.
	seedMachineRow(t, env, "m-free", "", "")
	for _, tc := range []struct {
		machine, name string
	}{
		{"m-unknown", "absent row"},
		{"m-free", "operator-less row"},
	} {
		wi := mustCreateExecWI(t, env, "machine ownership "+tc.name, nil, "")
		claim, err := m.Claim(wi, api.SessionClaimRequest{SessionID: secret(3), MachineID: tc.machine}, env.UserID)
		if err != nil {
			t.Fatalf("%s claim: %v", tc.name, err)
		}
		if claim.MachineID != tc.machine {
			t.Fatalf("%s recorded %q, want %s", tc.name, claim.MachineID, tc.machine)
		}
		if _, _, _, machine, _, _ := rowSession(t, env, wi); machine == nil || *machine != tc.machine {
			t.Fatalf("%s stored session_machine %v, want %s", tc.name, machine, tc.machine)
		}
	}
}

func TestAttachRecordsOnlyCallerOwnedMachine(t *testing.T) {
	env, m := sessionEnv(t)
	secret := strings.Repeat("b", 32)
	id := mustCreateExecWI(t, env, "machine ownership attach", nil, "")
	mustSessionClaim(t, m, env, id, secret)
	if err := m.Pause(id, secret, false, "", env.UserID); err != nil {
		t.Fatalf("pause: %v", err)
	}

	// Another operator's row: AUTH-403, the paused WI untouched — for a
	// plain caller and for a global admin alike.
	registerMachine(t, env, "m-att-foreign", env.UserID, "pk-att")
	registerMachine(t, env, "m-att-foreign2", env.UserIDB, "pk-att2")
	for _, tc := range []struct {
		caller, machine string
	}{
		{"caller", "m-att-foreign"}, // the writer names the admin's machine
		{"admin", "m-att-foreign2"}, // the admin names the writer's machine
	} {
		caller, who := tc.caller, env.UserIDB
		if caller == "admin" {
			who = env.UserID
		}
		_, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret, MachineID: tc.machine}, who)
		if !IsCode(err, api.ErrAuthForbidden) {
			t.Fatalf("%s foreign-machine attach: %v, want %s", caller, err, api.ErrAuthForbidden)
		}
		status, _, _, machine, _, cp := rowSession(t, env, id)
		if status != api.StatusPaused || cp || machine == nil || *machine != "m1" {
			t.Fatalf("%s rejected attach changed the row: status=%s machine=%v clean_pause=%v", caller, status, machine, cp)
		}
	}

	// An unknown machine is recorded by its name.
	claim, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret, MachineID: "m-att-unknown"}, env.UserID)
	if err != nil {
		t.Fatalf("unknown-machine attach: %v", err)
	}
	if claim.MachineID != "m-att-unknown" {
		t.Fatalf("unknown-machine attach answered %q, want m-att-unknown", claim.MachineID)
	}
	if _, _, _, machine, _, _ := rowSession(t, env, id); machine == nil || *machine != "m-att-unknown" {
		t.Fatalf("unknown-machine attach stored %v, want m-att-unknown", machine)
	}
	if got := w74mEventMachine(t, env, id, "session_attached"); got != "m-att-unknown" {
		t.Fatalf("session_attached event machine_id = %q, want m-att-unknown", got)
	}
}

// A claim may land before the machine's first heartbeat registers it; from
// that heartbeat on the machine holds the session like any other.
func TestClaimBeforeTheFirstHeartbeatKeepsItsMachine(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "claimed before the first heartbeat", nil, "")
	if _, err := m.Claim(id, api.SessionClaimRequest{SessionID: strings.Repeat("c", 32), MachineID: "m-late"}, env.UserIDB); err != nil {
		t.Fatalf("claim: %v", err)
	}
	registerMachine(t, env, "m-late", env.UserIDB, "pk-late")

	if _, _, err := env.WIs.AddNote(id, "m-late", api.RunNoteAdd{Kind: api.NoteKinds[0], Title: "a note", NotedAt: Now(), Dedup: "d1"}); err != nil {
		t.Fatalf("note: %v", err)
	}
	step, _ := json.Marshal(map[string]any{"step": "build", "since": Now(), "machine": "m-late"})
	if _, err := env.WIs.WriteAttr(id, api.AttrsWriteRequest{Key: api.CurrentStepKey, Value: step}, env.UserIDB, "m-late"); err != nil {
		t.Fatalf("current step: %v", err)
	}
	summary, _ := json.Marshal(map[string]any{
		"schema":     api.RunSummarySchema,
		"written_at": Now(),
		"work_item":  map[string]any{"id": id},
		"lane":       map[string]any{"source": api.LaneSourceInstalled, "name": "develop"},
		"capsule":    map[string]any{"id": "cap_1", "machine": "m-late", "session_ended_at": Now()},
		"outcome":    map[string]any{"status": api.StatusDone},
	})
	if _, err := NewRunSummaryManager(env.DB).Write(id, "m-late", summary); err != nil {
		t.Fatalf("run summary: %v", err)
	}
	if err := m.ForceEndGuarded(id, "stuck", env.UserIDB, ForceEndGuard{Basis: api.BasisHolderOperator, HolderOperator: env.UserIDB}); err != nil {
		t.Fatalf("the machine's operator ends the session: %v", err)
	}
}

// A paused work item continued under a machine name not registered yet (its
// host was renamed) is held by that name; a request naming no machine keeps
// the recorded one.
func TestAttachUnderANewMachineNameKeepsIt(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "continued under a new name", nil, "")
	secret := strings.Repeat("d", 32)
	if _, err := m.Claim(id, api.SessionClaimRequest{SessionID: secret, MachineID: "m-old"}, env.UserIDB); err != nil {
		t.Fatalf("claim: %v", err)
	}
	for _, machine := range []string{"m-renamed", ""} {
		if err := m.Pause(id, secret, false, "", env.UserIDB); err != nil {
			t.Fatalf("pause: %v", err)
		}
		claim, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret, MachineID: machine}, env.UserIDB)
		if err != nil {
			t.Fatalf("attach as %q: %v", machine, err)
		}
		if machine != "" {
			registerMachine(t, env, machine, env.UserIDB, "pk-renamed")
		} else if claim.MachineID != "m-renamed" {
			t.Errorf("an attach naming no machine recorded %q, want m-renamed kept", claim.MachineID)
		}
	}
	if err := m.ForceEndGuarded(id, "stuck", env.UserIDB, ForceEndGuard{Basis: api.BasisHolderOperator, HolderOperator: env.UserIDB}); err != nil {
		t.Fatalf("the new machine's operator ends the session: %v", err)
	}
}
