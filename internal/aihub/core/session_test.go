package core

import (
	"database/sql"
	"encoding/json"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func sessionEnv(t *testing.T) (*testEnv, *SessionManager) {
	t.Helper()
	env := newEnv(t)
	return env, NewSessionManager(env.DB)
}

func mustSessionClaim(t *testing.T, m *SessionManager, env *testEnv, wiID, secret string) *api.SessionClaim {
	t.Helper()
	if _, err := env.DB.Exec(`INSERT OR IGNORE INTO machines(id, last_heartbeat_at, role, operator_id)
		VALUES ('m1', ?1, 'runner', ?2)`, Now(), env.UserID); err != nil {
		t.Fatalf("seed m1: %v", err)
	}
	claim, err := m.Claim(wiID, api.SessionClaimRequest{
		SessionID: secret, MachineID: "m1",
	}, env.UserID)
	if err != nil {
		t.Fatalf("session claim: %v", err)
	}
	return claim
}

// rowSession reads the raw session columns; a nil pointer is NULL.
func rowSession(t *testing.T, env *testEnv, wiID string) (status string, hash, fp, machine, started *string, cleanPause bool) {
	t.Helper()
	var h, f, m, st sql.NullString
	err := env.DB.QueryRow(`SELECT status, session_hash, session_fingerprint, session_machine,
		session_started_at, clean_pause FROM work_items WHERE id=?1`, wiID).
		Scan(&status, &h, &f, &m, &st, &cleanPause)
	if err != nil {
		t.Fatalf("read session row: %v", err)
	}
	if h.Valid {
		hash = &h.String
	}
	if f.Valid {
		fp = &f.String
	}
	if m.Valid {
		machine = &m.String
	}
	if st.Valid {
		started = &st.String
	}
	return
}

func TestSessionClaimCASRace(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "race goal", nil, "")

	const racers = 2
	var wg sync.WaitGroup
	results := make([]*api.SessionClaim, racers)
	errs := make([]error, racers)
	for i := 0; i < racers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = m.Claim(id, api.SessionClaimRequest{
				SessionID: api.SessionFingerprint("racer") + strings.Repeat(string(rune('a'+i)), 60),
				MachineID: "m",
			}, env.UserID)
		}(i)
	}
	wg.Wait()

	wins := 0
	var winner *api.SessionClaim
	for i := 0; i < racers; i++ {
		switch {
		case errs[i] == nil:
			wins++
			if winner == nil {
				winner = results[i]
			}
		case IsCode(errs[i], api.ErrCoreConflict) && ErrorReason(errs[i]) == "ALREADY_HELD":
		default:
			t.Fatalf("racer %d: wrong error %v", i, errs[i])
		}
	}
	if wins != 1 || winner == nil {
		t.Fatalf("CAS race: %d winners, want exactly 1 (errs: %v)", wins, errs)
	}
	// The claim never exposes the winner's secret, so only the shape is checked.
	status, hash, fp, _, _, _ := rowSession(t, env, id)
	if status != api.StatusRunning || hash == nil || *hash == "" || fp == nil || *fp != winner.SessionFingerprint {
		t.Fatalf("winner's write did not land: status=%s hash=%v fp=%v", status, *hash, *fp)
	}
}

func TestSessionClaimReplayBySecret(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "idem goal", nil, "")
	secret := "0123456789abcdef0123456789abcdef"
	c1 := mustSessionClaim(t, m, env, id, secret)
	for i := 0; i < 2; i++ {
		c2, err := m.Claim(id, api.SessionClaimRequest{SessionID: secret, MachineID: "m1"}, env.UserID)
		if err != nil {
			t.Fatalf("replay %d: %v", i, err)
		}
		if !reflect.DeepEqual(c1, c2) {
			t.Fatalf("replay %d answered %+v, want the same claim %+v", i, c2, c1)
		}
	}
	if n := countEvents(t, env, id, "session_claimed"); n != 1 {
		t.Fatalf("a replay must write nothing: %d session_claimed events", n)
	}
	if _, err := m.Claim(id, api.SessionClaimRequest{SessionID: "ffffffffffffffffffffffffffffffff"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "ALREADY_HELD" {
		t.Fatalf("another secret must be refused ALREADY_HELD: %v", err)
	}
}

func TestSessionReplayAfterForceEndIsRefused(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "stale goal", nil, "")
	old := "0123456789abcdef0123456789abcdef"
	mustSessionClaim(t, m, env, id, old)
	if err := m.ForceEndGuarded(id, "machine lost", env.UserID, ForceEndGuard{}); err != nil {
		t.Fatalf("force-end: %v", err)
	}
	refused := func(when string) {
		t.Helper()
		_, err := m.Claim(id, api.SessionClaimRequest{SessionID: old, MachineID: "m1"}, env.UserID)
		if !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
			t.Fatalf("%s: the old session's claim must be refused STALE_SESSION: %v", when, err)
		}
	}
	refused("after force-end")
	if status, hash, _, _, _, _ := rowSession(t, env, id); status != api.StatusReady || hash != nil {
		t.Fatalf("a refused stale claim wrote the row: status=%s hash=%v", status, hash)
	}
	next := "fedcba9876543210fedcba9876543210"
	mustSessionClaim(t, m, env, id, next)
	refused("after supersession")
	if err := m.End(id, api.SessionEndRequest{SessionID: next, Status: api.StatusParked, Note: "stop"}, env.UserID); err != nil {
		t.Fatalf("end: %v", err)
	}
	refused("after the holder's end")
	if _, err := m.Claim(id, api.SessionClaimRequest{SessionID: next}, env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("the ended session's claim must be refused STALE_SESSION: %v", err)
	}
}

func countEvents(t *testing.T, env *testEnv, wiID, eventType string) int {
	t.Helper()
	events, err := env.WIs.Events(wiID)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	n := 0
	for _, e := range events {
		if e.Type == eventType {
			n++
		}
	}
	return n
}

func TestSessionAttachGates(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "12341234123412341234123412341234"
	id := mustCreateExecWI(t, env, "attach goal", nil, "")
	mustSessionClaim(t, m, env, id, secret)

	if _, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_ATTACHABLE" {
		t.Fatalf("attach of running WI allowed: %v", err)
	}
	if err := m.Pause(id, secret, false, "", env.UserID); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if _, err := m.Attach(id, api.SessionAttachRequest{SessionID: "wrong"}, env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("attach with wrong secret allowed: %v", err)
	}
	claim, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret, MachineID: "m1"}, env.UserID)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	if claim.SessionFingerprint != api.SessionFingerprint(secret) {
		t.Fatalf("attach answered a foreign fingerprint: %+v", claim)
	}
	found := false
	events, _ := env.WIs.Events(id)
	for _, e := range events {
		if e.Type == "session_attached" {
			found = true
		}
	}
	if !found {
		t.Fatalf("session_attached event missing")
	}
	if err := m.Pause(id, secret, true, "operator pause", env.UserID); err != nil {
		t.Fatalf("clean pause: %v", err)
	}
	st, _, _, _, _, cp := rowSession(t, env, id)
	if st != api.StatusPaused || !cp {
		t.Fatalf("clean pause did not land: status=%s clean_pause=%v", st, cp)
	}
	if _, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_ATTACHABLE" {
		t.Fatalf("attach of clean-paused WI allowed: %v", err)
	}
}

func TestSessionForceEnd(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "force-end goal", nil, "")
	oldSecret := "01010101010101010101010101010101"
	mustSessionClaim(t, m, env, id, oldSecret)

	if err := m.ForceEndGuarded(id, "machine lost", env.UserID, ForceEndGuard{}); err != nil {
		t.Fatalf("force-end: %v", err)
	}
	st, hash, fp, _, _, cp := rowSession(t, env, id)
	if st != api.StatusReady || cp || (hash != nil && *hash != "") || (fp != nil && *fp != "") {
		t.Fatalf("force-end did not clear the session: status=%s clean=%v hash=%v fp=%v", st, cp, hash, fp)
	}
	if err := env.Owners.CheckSessionCredential(id, id, oldSecret); err == nil {
		t.Fatal("old secret still authenticates")
	}
	if err := endDone(m, id, api.SessionEndRequest{SessionID: oldSecret, Status: api.StatusDone}, env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("old secret can still end: %v", err)
	}
	if err := m.Pause(id, oldSecret, false, "", env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("old secret can still pause: %v", err)
	}
	if v, err := m.Verify(id, oldSecret); err != nil || v.Matches {
		t.Fatalf("old secret still verifies: %+v %v", v, err)
	}
	found := false
	events, _ := env.WIs.Events(id)
	for _, e := range events {
		if e.Type != "session_superseded" {
			continue
		}
		found = true
		var p map[string]any
		if err := json.Unmarshal(e.Payload, &p); err != nil {
			t.Fatalf("superseded payload: %v", err)
		}
		if p["old_session_fingerprint"] != api.SessionFingerprint(oldSecret) ||
			p["from"] != api.StatusRunning || p["to"] != api.StatusReady || p["reason"] != "machine lost" {
			t.Fatalf("superseded event payload wrong: %s", e.Payload)
		}
	}
	if !found {
		t.Fatalf("session_superseded event missing")
	}
	mustSessionClaim(t, m, env, id, "02020202020202020202020202020202")

	pid := mustCreateExecWI(t, env, "force-end paused", nil, "")
	pSecret := "05050505050505050505050505050505"
	mustSessionClaim(t, m, env, pid, pSecret)
	if err := m.Pause(pid, pSecret, true, "operator", env.UserID); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if err := m.ForceEndGuarded(pid, "operator walked away", env.UserID, ForceEndGuard{}); err != nil {
		t.Fatalf("force-end of paused WI: %v", err)
	}
	st, hash, _, _, _, cp = rowSession(t, env, pid)
	if st != api.StatusReady || cp || (hash != nil && *hash != "") {
		t.Fatalf("paused force-end wrong: status=%s clean=%v hash=%v", st, cp, hash)
	}
	if err := endDone(m, pid, api.SessionEndRequest{SessionID: pSecret, Status: api.StatusDone}, env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("paused-holder old secret can still end: %v", err)
	}
}

func TestSessionForceEndRefusals(t *testing.T) {
	env, m := sessionEnv(t)
	qid := mustCreateExecWI(t, env, "queued force-end", nil, "")
	if err := m.ForceEndGuarded(qid, "r", env.UserID, ForceEndGuard{}); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_HELD" {
		t.Fatalf("force-end of queued WI allowed: %v", err)
	}
	id := mustCreateExecWI(t, env, "refusals", nil, "")
	secret := "06060606060606060606060606060606"
	mustSessionClaim(t, m, env, id, secret)
	for _, reason := range []string{"", "   "} {
		if err := m.ForceEndGuarded(id, reason, env.UserID, ForceEndGuard{}); !IsCode(err, api.ErrCoreBadInput) {
			t.Fatalf("empty reason %q accepted: %v", reason, err)
		}
	}
	if err := endDone(m, id, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone}, env.UserID); err != nil {
		t.Fatalf("end: %v", err)
	}
	if err := m.ForceEndGuarded(id, "r", env.UserID, ForceEndGuard{}); !IsCode(err, api.ErrCoreGone) || ErrorReason(err) != "TERMINAL_STATE" {
		t.Fatalf("force-end of terminal WI allowed: %v", err)
	}
}

func TestSessionEndFenceAndClear(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"
	id := mustCreateExecWI(t, env, "end goal", nil, "")
	mustSessionClaim(t, m, env, id, secret)

	if err := endDone(m, id, api.SessionEndRequest{SessionID: "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", Status: api.StatusDone}, env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("session-end fence broken: %v", err)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: "queued"}, env.UserID); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("bad status accepted: %v", err)
	}
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusParked, Note: "bounded fail"}, env.UserID); err != nil {
		t.Fatalf("session-end blocked: %v", err)
	}
	status, hash, fp, machine, started, clean := rowSession(t, env, id)
	if status != api.StatusParked || hash != nil || fp != nil || machine != nil || started != nil || clean {
		t.Fatalf("blocked did not clear the session row: status=%s hash=%v fp=%v machine=%v started=%v clean=%v",
			status, hash, fp, machine, started, clean)
	}
	found := false
	events, _ := env.WIs.Events(id)
	for _, e := range events {
		if e.Type == "session_ended" {
			found = true
			var p map[string]any
			_ = json.Unmarshal(e.Payload, &p)
			if p["status"] != api.StatusParked || p["session_fingerprint"] != api.SessionFingerprint(secret) {
				t.Fatalf("session_ended payload wrong: %s", e.Payload)
			}
		}
	}
	if !found {
		t.Fatalf("session_ended event missing")
	}
}

func TestOwnerDoorsOnBlockedWI(t *testing.T) {
	env, m := sessionEnv(t)
	id := mustCreateExecWI(t, env, "owner doors on blocked", nil, "")

	if _, err := env.WIs.ResumeParked(id, env.UserID, api.ResumeParkedRequest{To: api.StatusReady}); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_PARKED" {
		t.Fatalf("the resume door accepted a queued WI: %v", err)
	}

	secret := "1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a"
	mustSessionClaim(t, m, env, id, secret)
	if err := m.End(id, api.SessionEndRequest{SessionID: secret, Status: api.StatusParked, Note: "incomplete"}, env.UserID); err != nil {
		t.Fatalf("session-end blocked: %v", err)
	}

	if _, err := m.Claim(id, api.SessionClaimRequest{SessionID: "1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_CLAIMABLE" {
		t.Fatalf("a plain claim of a parked WI must still refuse: %v", err)
	}

	// TestResumeParkedTwoExits reads the row.
	if _, err := env.WIs.ResumeParked(id, env.UserID, api.ResumeParkedRequest{To: api.StatusReady}); err != nil {
		t.Fatalf("resume-blocked: %v", err)
	}
	reclaim := "1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c"
	mustSessionClaim(t, m, env, id, reclaim)

	if err := m.End(id, api.SessionEndRequest{SessionID: reclaim, Status: api.StatusParked, Note: "incomplete again"}, env.UserID); err != nil {
		t.Fatalf("second session-end blocked: %v", err)
	}
	if _, err := env.WIs.Cancel(id, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatalf("abandon (cancel) of the parked WI: %v", err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if wi.Status != api.StatusCanceled {
		t.Fatalf("the abandon exit must land canceled: %s", wi.Status)
	}
	if wi.ClosedAt == nil {
		t.Fatalf("the abandon exit must set closed_at")
	}
	status, hash, _, _, _, _ := rowSession(t, env, id)
	if status != api.StatusCanceled || hash != nil {
		t.Fatalf("the abandon exit must leave the session cleared: status=%s hash=%v", status, hash)
	}
	found := map[string]bool{}
	events, _ := env.WIs.Events(id)
	for _, e := range events {
		found[e.Type] = true
	}
	if !found["wi_resumed"] || !found["work_item_canceled"] {
		t.Fatalf("the exits' events missing: %v", found)
	}
}

func TestSessionClaimGates(t *testing.T) {
	env, m := sessionEnv(t)
	tid := mustCreateExecWI(t, env, "terminal gate", nil, "")
	mustSessionClaim(t, m, env, tid, "12121212121212121212121212121212")
	if err := endDone(m, tid, api.SessionEndRequest{SessionID: "12121212121212121212121212121212", Status: api.StatusDone}, env.UserID); err != nil {
		t.Fatalf("end: %v", err)
	}
	if _, err := m.Claim(tid, api.SessionClaimRequest{SessionID: "13131313131313131313131313131313"}, env.UserID); !IsCode(err, api.ErrCoreGone) || ErrorReason(err) != "TERMINAL_STATE" {
		t.Fatalf("terminal claim not refused: %v", err)
	}
	rid := mustCreateWI(t, env, "registry gate", nil, "")
	if _, err := m.Claim(rid, api.SessionClaimRequest{SessionID: "14141414141414141414141414141414"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "NOT_CLAIMABLE" {
		t.Fatalf("registration claim allowed: %v", err)
	}
	// DEPENDENCY_BLOCKED wins over NOT_CLAIMABLE for a work item with both
	// problems.
	blocker := mustCreateExecWI(t, env, "blocker exec", nil, "")
	blockedReg := mustCreateWI(t, env, "blocked registry", nil, "")
	mustReady(t, env, blockedReg)
	if err := env.WIs.AddDependency(blocker, blockedReg, "blocks"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Claim(blockedReg, api.SessionClaimRequest{SessionID: "15151515151515151515151515151515"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "DEPENDENCY_BLOCKED" {
		t.Fatalf("dependency diagnosis lost: %v", err)
	}
	blockedExec := mustCreateExecWI(t, env, "blocked exec", nil, "")
	if err := env.WIs.AddDependency(blocker, blockedExec, "blocks"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Claim(blockedExec, api.SessionClaimRequest{SessionID: "16161616161616161616161616161616"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "DEPENDENCY_BLOCKED" {
		t.Fatalf("dependency-blocked exec claim allowed: %v", err)
	}
}

func TestCheckSessionCredentialSessionPath(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a"
	id := mustCreateExecWI(t, env, "push auth", nil, "")
	mustSessionClaim(t, m, env, id, secret)

	if err := env.Owners.CheckSessionCredential(id, id, secret); err != nil {
		t.Fatalf("valid session secret rejected: %v", err)
	}
	err := env.Owners.CheckSessionCredential(id, id, "1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b")
	if !IsCode(err, api.ErrGitUnauthorized) || ErrorReason(err) != "BAD_CREDENTIAL" {
		t.Fatalf("wrong secret accepted: %v", err)
	}
	if !strings.Contains(err.Error(), api.SessionFingerprint(secret)) {
		t.Fatalf("mismatch does not name the holder: %v", err)
	}
	if err := m.Pause(id, secret, false, "", env.UserID); err != nil {
		t.Fatalf("pause: %v", err)
	}
	err = env.Owners.CheckSessionCredential(id, id, secret)
	if !IsCode(err, api.ErrGitForbidden) || ErrorReason(err) != "PAUSED" {
		t.Fatalf("paused push not refused: %v", err)
	}
	if _, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret}, env.UserID); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if err := m.ForceEndGuarded(id, "swap", env.UserID, ForceEndGuard{}); err != nil {
		t.Fatalf("force-end: %v", err)
	}
	if err := env.Owners.CheckSessionCredential(id, id, secret); !IsCode(err, api.ErrGitUnauthorized) {
		t.Fatalf("superseded secret still valid: %v", err)
	}
	if err := env.Owners.CheckSessionCredential(id, "otheruser", "1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c"); !IsCode(err, api.ErrGitUnauthorized) {
		t.Fatalf("wrong username accepted: %v", err)
	}
}

func TestSessionPauseCleanFlagDistinction(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d"
	id := mustCreateExecWI(t, env, "pause flags", nil, "")
	mustSessionClaim(t, m, env, id, secret)

	if err := m.Pause(id, secret, false, "", env.UserID); err != nil {
		t.Fatalf("shutdown pause: %v", err)
	}
	st, hash, _, _, _, cp := rowSession(t, env, id)
	if st != api.StatusPaused || cp || hash == nil || *hash != api.SessionHashHex(secret) {
		t.Fatalf("shutdown pause wrong: status=%s clean=%v hash=%v", st, cp, hash)
	}
	// Attach back first: a paused work item cannot be paused again.
	if _, err := m.Attach(id, api.SessionAttachRequest{SessionID: secret}, env.UserID); err != nil {
		t.Fatalf("attach: %v", err)
	}
	if err := m.Pause(id, secret, true, "operator", env.UserID); err != nil {
		t.Fatalf("operator pause: %v", err)
	}
	st, hash, _, _, _, cp = rowSession(t, env, id)
	if st != api.StatusPaused || !cp || hash == nil {
		t.Fatalf("operator pause wrong: status=%s clean=%v", st, cp)
	}
	n := 0
	events, _ := env.WIs.Events(id)
	for _, e := range events {
		if e.Type == "session_paused" {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("session_paused events = %d, want 2", n)
	}
	if err := m.Pause(id, "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e", true, "", env.UserID); !IsCode(err, api.ErrCoreForbidden) || ErrorReason(err) != "STALE_SESSION" {
		t.Fatalf("foreign pause allowed: %v", err)
	}
}

func TestWorkItemCarriesPublicSessionBlockNeverHash(t *testing.T) {
	env, m := sessionEnv(t)
	secret := "1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f"
	id := mustCreateExecWI(t, env, "view goal", nil, "")
	mustSessionClaim(t, m, env, id, secret)

	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	view, err := env.WIs.Get(wi.ID, GetOptions{})
	if err != nil {
		t.Fatalf("view: %v", err)
	}
	if view.SessionFingerprint != api.SessionFingerprint(secret) ||
		view.SessionMachine != "m1" ||
		view.SessionStartedAt == "" || view.CleanPause {
		t.Fatalf("view session block wrong: %+v", view.SessionPublic)
	}
	blob, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(blob), "session_hash") || strings.Contains(string(blob), secret) {
		t.Fatalf("view leaks the hash or the secret: %s", blob)
	}
	id2 := mustCreateExecWI(t, env, "unheld view", nil, "")
	wi2, _ := env.WIs.Get(id2, GetOptions{})
	view2, err := env.WIs.Get(wi2.ID, GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if view2.SessionFingerprint != "" || view2.CleanPause {
		t.Fatalf("unheld view block not empty: %+v", view2.SessionPublic)
	}
}

// The single connection serializes the PATCH and the claim: the claim always
// succeeds, and the PATCH succeeds only if it came first (the claim then froze
// the renamed bundle).
func TestRacePatchBundleVsClaim(t *testing.T) {
	env, m := sessionEnv(t)
	const original, renamed = "w140-race1-original", "w140-race1-renamed"
	patchWins, claimFirst := 0, 0
	rounds := 10 // every round's claim stays running: the project's cap must allow them all
	if _, err := env.Admin.PatchProject("alpha", ProjectPatchRequest{MaxRunning: &rounds}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < rounds; i++ {
		wi, err := fileWI(env, CreateRequest{
			Project: "alpha", Goal: "w140 race1", Reporter: env.UserID,
			BundleName: strPtrTest(original),
		})
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		var patchErr, claimErr error
		var wg sync.WaitGroup
		start := make(chan struct{})
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, patchErr = env.WIs.PatchJudged(wi.ID, map[string]json.RawMessage{"bundle_name": json.RawMessage(`"` + renamed + `"`)}, env.UserID, "")
		}()
		go func() {
			defer wg.Done()
			<-start
			_, claimErr = m.Claim(wi.ID, api.SessionClaimRequest{SessionID: "w140-race1-secret"}, env.UserID)
		}()
		close(start)
		wg.Wait()

		if claimErr != nil {
			t.Fatalf("round %d: a concurrent bundle PATCH must never refuse the claim: %v", i, claimErr)
		}
		got, err := env.WIs.Get(wi.ID, GetOptions{})
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		if got.Status != api.StatusRunning {
			t.Fatalf("round %d: status = %s, want running", i, got.Status)
		}
		want := original
		if patchErr == nil {
			patchWins++
			want = renamed
		} else {
			claimFirst++
			if !IsCode(patchErr, api.ErrCoreBadInput) && !IsCode(patchErr, api.ErrCoreConflict) {
				t.Fatalf("round %d: a PATCH serialized after the claim is not a typed refusal: %v", i, patchErr)
			}
		}
		if got.BundleName == nil || *got.BundleName != want {
			t.Fatalf("round %d: bundle = %v, want %s (patchErr=%v)", i, got.BundleName, want, patchErr)
		}
		if _, err := env.WIs.PatchJudged(wi.ID, map[string]json.RawMessage{"bundle_name": json.RawMessage(`"w140-race1-late"`)}, env.UserID, ""); err == nil {
			t.Fatalf("round %d: bundle PATCH after the claim succeeded; the bundle must be frozen", i)
		}
	}
	t.Logf("w140 race1: PATCH serialized first %d, claim first %d of 10 rounds", patchWins, claimFirst)
}

// Failed and canceled blockers and removed edges are cascade_tx_test.go's.
func TestDependencyOnlyWrappedBlockerReleases(t *testing.T) {
	env, m := sessionEnv(t)
	blocker := mustCreateExecWI(t, env, "blocker that wraps", nil, "")
	dep := mustCreateExecWI(t, env, "after the wrapped one", nil, "")
	if err := env.WIs.AddDependency(blocker, dep, "blocks"); err != nil {
		t.Fatal(err)
	}
	inItems := func() bool {
		t.Helper()
		q, err := env.WIs.ReadyQueue("alpha")
		if err != nil {
			t.Fatalf("ready queue: %v", err)
		}
		return hasQueuedID(queueIDs(t, q, "items"), dep)
	}
	waitingFor := func() []WaitingBlocker {
		t.Helper()
		v, err := env.WIs.Get(dep, GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return v.WaitingFor
	}
	if w := waitingFor(); len(w) != 1 || w[0].Status != api.StatusReady || w[0].Slug == "" {
		t.Fatalf("waiting_for on a queued blocker = %+v", w)
	}
	secret := "23232323232323232323232323232323"
	mustSessionClaim(t, m, env, blocker, secret)
	if inItems() {
		t.Fatalf("a running blocker released its dependent")
	}
	if err := endDone(m, blocker, api.SessionEndRequest{SessionID: secret, Status: api.StatusDone}, env.UserID); err != nil {
		t.Fatalf("end wrapped: %v", err)
	}
	if !inItems() || len(waitingFor()) != 0 {
		t.Fatalf("a wrapped blocker did not release its dependent")
	}
	mustSessionClaim(t, m, env, dep, "24242424242424242424242424242424")
	if w := waitingFor(); len(w) != 0 {
		t.Fatalf("running WI carries waiting_for %+v", w)
	}
}

func TestUnbindRefusedWhileBlocking(t *testing.T) {
	env := newEnv(t)
	a := mustCreateExecWI(t, env, "blocker", nil, "")
	b := mustCreateExecWI(t, env, "dependent", nil, "")
	if err := env.WIs.AddDependency(a, b, "blocks"); err != nil {
		t.Fatal(err)
	}
	bSlug := func() string {
		wi, err := env.WIs.Get(b, GetOptions{})
		if err != nil {
			t.Fatal(err)
		}
		return wi.Slug
	}()
	_, err := env.WIs.PatchJudged(a, map[string]json.RawMessage{"bundle_name": json.RawMessage(`null`)}, env.UserID, "")
	if !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "BLOCKER_STILL_BLOCKS" ||
		!strings.Contains(err.Error(), bSlug) || !strings.Contains(err.Error(), "remove the edges first") {
		t.Fatalf("unbind of a blocker: %v", err)
	}
	if _, err := env.WIs.PatchJudged(a, map[string]json.RawMessage{"bundle_name": json.RawMessage(`"other-bundle"`)}, env.UserID, ""); err != nil {
		t.Fatalf("rebind of a blocker refused: %v", err)
	}
	if err := env.WIs.RemoveDependency(a, b, "blocks"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.WIs.PatchJudged(a, map[string]json.RawMessage{"bundle_name": json.RawMessage(`null`)}, env.UserID, ""); err != nil {
		t.Fatalf("unbind after edge removal: %v", err)
	}
}
