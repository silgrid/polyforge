package core

// claimowner_test.go: a work item runs on its executor's primary host —
// the executor is its assignee, else the user its claim_for names, else its
// reporter; the primary host is the first machine that user registered,
// until they name another. Every other machine's claim is refused
// CLAIM_HELD, and the ready queue's items view asked for that machine says
// why as held_by. A user with no registered machine holds nothing.

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// ownerRegister registers machine for user through the heartbeat path.
func ownerRegister(t *testing.T, env *testEnv, user, machine string) {
	t.Helper()
	if _, err := env.Admin.HeartbeatAuthorized(MachineHeartbeat{MachineID: machine, PublicKey: "pk-" + machine, Role: api.MachineRoleRunner},
		HeartbeatProof{CallerID: user, Signed: true, KeyB64: "pk-" + machine}, nil); err != nil {
		t.Fatalf("register %s for %s: %v", machine, user, err)
	}
}

func ownerClaim(h *holdEnv, id, user, machine string) error {
	h.n++
	_, err := h.sm.Claim(id, api.SessionClaimRequest{SessionID: fmt.Sprintf("%032x", h.n+1000), MachineID: machine}, user)
	return err
}

func ownerHeldFor(t *testing.T, env *testEnv, machine string) map[string]string {
	t.Helper()
	q, err := env.WIs.ReadyQueueItemsFor("alpha", machine)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, r := range SlimReadyItems(q).Items {
		out[r.ID] = r.HeldBy
	}
	return out
}

func ownerWI(t *testing.T, env *testEnv, goal, reporter string) string {
	t.Helper()
	wi, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: goal, Priority: api.PriorityNormal, Reporter: reporter, BundleName: strPtrTest("demo-bundle")})
	if err != nil {
		t.Fatal(err)
	}
	mustReady(t, env, wi.ID)
	return wi.ID
}

func TestClaimOwnerEachUsersWorkItemsRunOnTheirOwnHost(t *testing.T) {
	h := newHoldEnv(t)
	env := h.env
	if _, err := env.Admin.PatchProject("alpha", ProjectPatchRequest{Members: &[]api.ProjectMember{{UserID: env.UserIDB, Role: "writer"}}}); err != nil {
		t.Fatal(err)
	}
	ownerRegister(t, env, env.UserID, "m-root")
	ownerRegister(t, env, env.UserIDB, "m-second")
	mine := ownerWI(t, env, "root's", env.UserID)
	theirs := ownerWI(t, env, "second's", env.UserIDB)

	held := ownerHeldFor(t, env, "m-second")
	if held[theirs] != "" || !strings.Contains(held[mine], "m-root") {
		t.Fatalf("held_by for m-second: %v", held)
	}
	if held := ownerHeldFor(t, env, "m-root"); held[mine] != "" || !strings.Contains(held[theirs], "m-second") {
		t.Fatalf("held_by for m-root: %v", held)
	}
	if held := h.heldBy(); held[mine] != "" || held[theirs] != "" {
		t.Fatalf("held_by asked for no machine judges no executor: %v", held)
	}
	wantHeld(t, ownerClaim(h, mine, env.UserIDB, "m-second"), "m-root")
	wantHeld(t, ownerClaim(h, mine, env.UserID, ""), "m-root")

	// a new executor moves it to their host
	reassign := func(id string, user any) error {
		raw, _ := json.Marshal(user)
		_, err := env.WIs.Patch(id, map[string]json.RawMessage{"assignee": raw}, env.UserID)
		return err
	}
	if err := reassign(mine, env.UserIDB); err != nil {
		t.Fatalf("assign: %v", err)
	}
	wantHeld(t, ownerClaim(h, mine, env.UserID, "m-root"), "m-second")
	if err := ownerClaim(h, mine, env.UserIDB, "m-second"); err != nil {
		t.Fatalf("the new executor's host: %v", err)
	}
	if err := reassign(theirs, "usr_nobody"); err == nil {
		t.Fatal("an unknown assignee was accepted")
	}
	if err := reassign(mine, env.UserID); err == nil || !strings.Contains(err.Error(), "running") {
		t.Fatalf("assigning a running work item: %v", err)
	}
	if err := reassign(theirs, nil); err != nil {
		t.Fatalf("clearing the assignee: %v", err)
	}
	if err := ownerClaim(h, theirs, env.UserIDB, "m-second"); err != nil {
		t.Fatalf("the reporter's host: %v", err)
	}
}

func TestClaimOwnerOneUserTwoHostsFirstRegisteredClaims(t *testing.T) {
	h := newHoldEnv(t)
	env := h.env
	ownerRegister(t, env, env.UserID, "m-first")
	ownerRegister(t, env, env.UserID, "m-later")
	if me, err := env.Admin.Me(env.UserID); err != nil || me.PrimaryMachineID != "m-first" {
		t.Fatalf("primary after two registrations: %+v %v", me, err)
	}
	a := ownerWI(t, env, "a", env.UserID)
	b := ownerWI(t, env, "b", env.UserID)
	wantHeld(t, ownerClaim(h, a, env.UserID, "m-later"), "m-first")
	if err := ownerClaim(h, a, env.UserID, "m-first"); err != nil {
		t.Fatalf("the first host: %v", err)
	}

	// naming another primary host moves the rest there
	if err := env.Admin.SetPrimaryMachine(env.UserIDB, "m-later"); err == nil {
		t.Fatal("another operator named the machine primary")
	}
	if err := env.Admin.SetPrimaryMachine(env.UserID, "m-nowhere"); err == nil {
		t.Fatal("an unknown machine was named primary")
	}
	if err := env.Admin.SetPrimaryMachine(env.UserID, "m-later"); err != nil {
		t.Fatal(err)
	}
	wantHeld(t, ownerClaim(h, b, env.UserID, "m-first"), "m-later")
	if err := ownerClaim(h, b, env.UserID, "m-later"); err != nil {
		t.Fatalf("the new primary host: %v", err)
	}
}

func TestClaimOwnerOfflinePrimaryWaitsAndClaimForPicksTheExecutor(t *testing.T) {
	h := newHoldEnv(t)
	env := h.env
	if _, err := env.Admin.PatchProject("alpha", ProjectPatchRequest{Members: &[]api.ProjectMember{{UserID: env.UserIDB, Role: "writer"}}}); err != nil {
		t.Fatal(err)
	}
	ownerRegister(t, env, env.UserID, "m-root")
	ownerRegister(t, env, env.UserIDB, "m-second")
	if _, err := env.DB.Exec(`UPDATE machines SET last_heartbeat_at='2000-01-01T00:00:00Z' WHERE id='m-root'`); err != nil {
		t.Fatal(err)
	}
	stale := ownerWI(t, env, "the reporter's host is long gone", env.UserID)
	wantHeld(t, ownerClaim(h, stale, env.UserIDB, "m-second"), "m-root")

	fix, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "a fix for second's landing", Priority: api.PriorityNormal, Reporter: env.UserID,
		BundleName: strPtrTest("demo-bundle"), Attrs: nil})
	if err != nil {
		t.Fatal(err)
	}
	value, _ := json.Marshal(map[string]any{"user": env.UserIDB, "reason": "fixes:alpha#1"})
	if _, err := env.WIs.WriteAttr(fix.ID, api.AttrsWriteRequest{Key: api.ClaimForKey, Value: value}, env.UserID, "m-root"); err != nil {
		t.Fatal(err)
	}
	mustReady(t, env, fix.ID)
	wantHeld(t, ownerClaim(h, fix.ID, env.UserID, "m-root"), "m-second")
	if err := ownerClaim(h, fix.ID, env.UserIDB, "m-second"); err != nil {
		t.Fatalf("claim_for's host: %v", err)
	}

	// a user who registered no machine holds nothing
	if _, err := env.DB.Exec(`UPDATE users SET primary_machine_id=NULL WHERE id=?1`, env.UserID); err != nil {
		t.Fatal(err)
	}
	if err := ownerClaim(h, stale, env.UserIDB, "m-second"); err != nil {
		t.Fatalf("a work item whose executor has no host: %v", err)
	}
}
