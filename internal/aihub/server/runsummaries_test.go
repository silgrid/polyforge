package server

// runsummaries_test.go: a run summary is written only by the machine
// holding the work item's session, only for a session end that is due;
// its envelope is checked (schema tag, this work item, this machine, the
// outcome, the lane, the times, the size); the same session and outcome
// written again replace their row, another outcome or a later session adds
// one; the lane columns carry the summary's own fields.

import (
	"crypto/ed25519"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func runSummaryDoc(wi, machine, outcome, ended string, version any) map[string]any {
	return map[string]any{
		"schema":     api.RunSummarySchema,
		"written_at": ended,
		"work_item":  map[string]any{"id": wi, "slug": "alpha#1", "project": "alpha"},
		"lane":       map[string]any{"source": "installed", "name": "develop", "version": version, "hash": "sha256:abc", "max_rewinds": 2},
		"capsule":    map[string]any{"id": "cap_1", "machine": machine, "first_claim_at": ended, "session_claimed_at": ended, "session_ended_at": ended},
		"outcome":    map[string]any{"status": outcome, "reason": "", "reason_kind": ""},
	}
}

var rsNonce int

func putRunSummary(t *testing.T, e *srvEnv, wi, machine string, priv ed25519.PrivateKey, summary any) (int, []byte) {
	t.Helper()
	rsNonce++
	return e.doSigned(t, "PUT", "/api/v1/work-items/"+wi+"/run-summary", e.key, machine, priv, 0,
		map[string]any{"summary": summary, "nonce": strconv.Itoa(rsNonce)})
}

func TestRunSummaryWriteIsTheHoldersPerSessionEnd(t *testing.T) {
	e := newSrvEnv(t)
	wi := createExecWIOverHTTP(t, e, "rs")
	priv, _ := signedMachineFor(t, e, "m_rs", e.adminID)
	other, _ := signedMachineFor(t, e, "m_rs_other", e.adminID)
	doc := runSummaryDoc(wi, "m_rs", "parked", "2026-12-07T10:00:00Z", nil)

	if code, raw := e.do(t, "PUT", "/api/v1/work-items/"+wi+"/run-summary", e.key, map[string]any{"summary": doc}, nil); code != http.StatusUnauthorized {
		t.Fatalf("an unsigned write: %d %s", code, raw)
	}
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, doc); code != http.StatusConflict || !strings.Contains(string(raw), "NOT_SESSION_MACHINE") {
		t.Fatalf("no session: %d %s", code, raw)
	}
	holdSession(t, e, wi, "m_rs", api.StatusRunning)
	if code, raw := putRunSummary(t, e, wi, "m_rs_other", other, runSummaryDoc(wi, "m_rs_other", "parked", "2026-12-07T10:00:00Z", nil)); code != http.StatusConflict {
		t.Fatalf("another machine: %d %s", code, raw)
	}
	for name, mutate := range map[string]func(m map[string]any){
		"another schema":        func(m map[string]any) { m["schema"] = "pf-run-summary/2" },
		"another work item":     func(m map[string]any) { m["work_item"] = map[string]any{"id": "wi_other"} },
		"another machine":       func(m map[string]any) { m["capsule"].(map[string]any)["machine"] = "m_x" },
		"no capsule":            func(m map[string]any) { m["capsule"].(map[string]any)["id"] = "" },
		"an outcome not an end": func(m map[string]any) { m["outcome"] = map[string]any{"status": "running"} },
		"no lane name":          func(m map[string]any) { m["lane"].(map[string]any)["name"] = "" },
		"an unknown source":     func(m map[string]any) { m["lane"].(map[string]any)["source"] = "git" },
		"a bad time":            func(m map[string]any) { m["written_at"] = "yesterday" },
	} {
		bad := runSummaryDoc(wi, "m_rs", "parked", "2026-12-07T10:00:00Z", nil)
		mutate(bad)
		if code, raw := putRunSummary(t, e, wi, "m_rs", priv, bad); code != http.StatusBadRequest {
			t.Errorf("%s: %d %s, want 400", name, code, raw)
		}
	}
	big := runSummaryDoc(wi, "m_rs", "parked", "2026-12-07T10:00:00Z", nil)
	big["steps"] = strings.Repeat("x", api.RunSummaryMaxBytes)
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, big); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("a summary over the bound: %d %.200s", code, raw)
	}
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, []any{}); code != http.StatusBadRequest {
		t.Fatalf("a summary that is no object: %d %s", code, raw)
	}

	var first, again, done api.RunSummaryRecord
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, doc); code != http.StatusOK {
		t.Fatalf("the holder's write: %d %s", code, raw)
	} else if err := jsonInto(raw, &first); err != nil {
		t.Fatal(err)
	}
	doc["written_at"] = "2026-12-07T10:00:05Z"
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, doc); code != http.StatusOK {
		t.Fatalf("the same end again: %d %s", code, raw)
	} else if err := jsonInto(raw, &again); err != nil {
		t.Fatal(err)
	}
	if !first.Created || again.Created || again.ID != first.ID || again.WrittenAt != "2026-12-07T10:00:05Z" {
		t.Fatalf("the same session and outcome replace their row: %+v then %+v", first, again)
	}
	holdSession(t, e, wi, "m_rs", api.StatusWrapping)
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, runSummaryDoc(wi, "m_rs", "done", "2026-12-07T11:00:00Z", 3)); code != http.StatusOK {
		t.Fatalf("the done end in wrapping: %d %s", code, raw)
	} else if err := jsonInto(raw, &done); err != nil {
		t.Fatal(err)
	}
	if !done.Created || done.ID == first.ID {
		t.Fatalf("another outcome is another row: %+v", done)
	}
	if _, err := e.db.Exec(`UPDATE work_items SET session_fingerprint='f2' WHERE id=?1`, wi); err != nil {
		t.Fatal(err)
	}
	var later api.RunSummaryRecord
	putRunSummary(t, e, wi, "m_rs", priv, runSummaryDoc(wi, "m_rs", "done", "2026-12-07T12:00:00Z", 3))
	_, raw := putRunSummary(t, e, wi, "m_rs", priv, runSummaryDoc(wi, "m_rs", "done", "2026-12-07T12:00:00Z", 3))
	if err := jsonInto(raw, &later); err != nil || later.Created {
		t.Fatalf("a later session's end: %s", raw)
	}
	var rows int
	var name, source, hash, ended string
	var version *int64
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM run_summaries WHERE work_item_id=?1`, wi).Scan(&rows); err != nil || rows != 3 {
		t.Fatalf("rows: %d %v, want 3 (parked, done, the later session's done)", rows, err)
	}
	if err := e.db.QueryRow(`SELECT lane_name, lane_source, lane_version, lane_hash, session_ended_at FROM run_summaries WHERE id=?1`, done.ID).
		Scan(&name, &source, &version, &hash, &ended); err != nil {
		t.Fatal(err)
	}
	if name != "develop" || source != "installed" || version == nil || *version != 3 || hash != "sha256:abc" || ended != "2026-12-07T11:00:00Z" {
		t.Fatalf("the lane columns: %s %s %v %s %s", name, source, version, hash, ended)
	}
	setStatus(t, e, wi, api.StatusDone)
	holdSession(t, e, wi, "m_rs", api.StatusDone)
	if code, raw := putRunSummary(t, e, wi, "m_rs", priv, doc); code != http.StatusConflict {
		t.Fatalf("a done work item: %d %s", code, raw)
	}
}
