package server

// pf295_ready_items_test.go (QUEUE-LOAD): the ready queue's
// ?view=items answer — the one a host's auto-pull asks for every few
// seconds. It carries only the executable segment, each row without the
// ticket's content and attrs but with the content_facts the drain checks
// read, and echoes the view; a request without the parameter (an older
// host, `pf doctor`, `pf queue --ready`) keeps the three-segment answer.

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// pf295Keys answers an object's keys, sorted.
func pf295Keys(m map[string]json.RawMessage) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

func TestReadyQueueItemsView(t *testing.T) {
	e := newSrvEnv(t)
	const marked = "## 验收\n\n- AC1 the queue answers\n\n## 分析\n\nthe draft\n"
	big := strings.Repeat("body ", 4000)
	analysed := w286CreateWI(t, e, map[string]any{"goal": "analysed", "bundle_name": "develop", "content": marked,
		"labels": []string{"l1"}, "attrs": map[string]any{"split": map[string]any{"origin": "x"}}})
	plain := w286CreateWI(t, e, map[string]any{"goal": "plain", "bundle_name": "develop", "content": big})
	w286CreateWI(t, e, map[string]any{"goal": "registration", "content": big})
	runner, runnerKey := memberUser(t, e, "pf295-runner", "writer")
	w74mSeedMachine(t, e, "m-pf295", runner)
	running := w286CreateWI(t, e, map[string]any{"goal": "running", "bundle_name": "develop", "content": big})
	fleetClaim(t, e, runnerKey, running, "m-pf295")

	// The default answer: three segments, full rows (the regression pin).
	var full map[string]json.RawMessage
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue", e.key, nil, &full); code != http.StatusOK {
		t.Fatalf("default ready-queue: %d %s", code, raw)
	}
	if got := pf295Keys(full); got != "items,paused,project,running" {
		t.Fatalf("default answer keys = %s", got)
	}
	var fullItems, fullRunning []map[string]json.RawMessage
	_ = json.Unmarshal(full["items"], &fullItems)
	_ = json.Unmarshal(full["running"], &fullRunning)
	if len(fullItems) != 2 || len(fullRunning) != 1 {
		t.Fatalf("default answer: %d items, %d running: %s", len(fullItems), len(fullRunning), full["items"])
	}
	// The running row carries the session block.
	_, _, fp, _ := wibSession(t, e, running)
	if row := fullRunning[0]; string(row["id"]) != `"`+running+`"` || fp == "" || string(row["session_fingerprint"]) != `"`+fp+`"` ||
		string(row["session_machine"]) != `"m-pf295"` || string(row["clean_pause"]) == "true" {
		t.Fatalf("the running row lost its session block: %s", full["running"])
	}
	for _, row := range fullItems {
		if _, ok := row["content_facts"]; ok {
			t.Fatalf("a default row carries content_facts: %v", pf295Keys(row))
		}
		if string(row["content"]) == "null" {
			t.Fatalf("a default row lost its content")
		}
	}

	// The items view: one segment, the same rows less content and attrs, plus content_facts and the claim fields, the view echoed.
	var slim map[string]json.RawMessage
	code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view=items", e.key, nil, &slim)
	if code != http.StatusOK {
		t.Fatalf("items view: %d %s", code, raw)
	}
	if got := pf295Keys(slim); got != "items,project,view" {
		t.Fatalf("items view keys = %s (%s)", got, raw)
	}
	if string(slim["view"]) != `"items"` || string(slim["project"]) != `"alpha"` {
		t.Fatalf("items view echo: view %s project %s", slim["view"], slim["project"])
	}
	var slimItems []map[string]json.RawMessage
	_ = json.Unmarshal(slim["items"], &slimItems)
	if len(slimItems) != len(fullItems) {
		t.Fatalf("items view has %d rows, the default answer %d", len(slimItems), len(fullItems))
	}
	contents := map[string]string{}
	for _, row := range fullItems {
		var id, content string
		_ = json.Unmarshal(row["id"], &id)
		_ = json.Unmarshal(row["content"], &content)
		contents[id] = content
	}
	for i, row := range slimItems {
		var id string
		_ = json.Unmarshal(row["id"], &id)
		var wantID string
		_ = json.Unmarshal(fullItems[i]["id"], &wantID)
		if id != wantID {
			t.Fatalf("row %d is %s, the default answer's is %s: the order must be the same", i, id, wantID)
		}
		if string(row["content"]) != "null" || string(row["attrs"]) != "null" {
			t.Fatalf("row %s still carries content %.40s / attrs %s", id, row["content"], row["attrs"])
		}
		var facts api.ContentFacts
		if err := json.Unmarshal(row["content_facts"], &facts); err != nil {
			t.Fatalf("row %s content_facts %s: %v", id, row["content_facts"], err)
		}
		if facts != api.ContentFactsOf(contents[id]) {
			t.Fatalf("row %s content_facts = %+v, want %+v", id, facts, api.ContentFactsOf(contents[id]))
		}
		// every other field is the default row's, byte for byte (the landing-lock
		// projection is stamped at read time: its state is compared)
		for k, v := range fullItems[i] {
			if k == "content" || k == "attrs" {
				continue
			}
			if k == "landing_lock" {
				var a, b struct {
					State string `json:"state"`
				}
				_ = json.Unmarshal(v, &a)
				_ = json.Unmarshal(row[k], &b)
				if a.State == "" || a.State != b.State {
					t.Fatalf("row %s landing_lock %s, the default answer's %s", id, row[k], v)
				}
				continue
			}
			if string(row[k]) != string(v) {
				t.Fatalf("row %s field %s = %s, the default answer's %s", id, k, row[k], v)
			}
		}
		// plus content_facts, the claim fields (waited_by, required_capabilities; claim_for only when set)
		// and the analysis facts (components, foundational)
		if len(row) != len(fullItems[i])+5 {
			t.Fatalf("row %s keys %s, the default row's %s plus content_facts, waited_by, required_capabilities, components and foundational", id, pf295Keys(row), pf295Keys(fullItems[i]))
		}
	}
	var byID = map[string]api.ContentFacts{}
	for _, row := range slimItems {
		var id string
		var f api.ContentFacts
		_ = json.Unmarshal(row["id"], &id)
		_ = json.Unmarshal(row["content_facts"], &f)
		byID[id] = f
	}
	if byID[analysed] != (api.ContentFacts{Acceptance: true, Analysis: true}) || byID[plain] != (api.ContentFacts{}) {
		t.Fatalf("content_facts by id = %+v", byID)
	}
	if len(raw) >= len(big) {
		t.Fatalf("the items view is %d bytes: it still carries a ticket body", len(raw))
	}
}

// TestReadyQueueViewRefusals: an unknown view is CORE-400; the read
// gate is the default answer's for every view (an outsider's 403/404 alike).
func TestReadyQueueViewRefusals(t *testing.T) {
	e := newSrvEnv(t)
	for _, v := range []string{"summary", "ITEMS", "items,running"} {
		code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view="+v, e.key, nil, nil)
		if code != http.StatusBadRequest || !strings.Contains(string(raw), api.ErrCoreBadInput) {
			t.Fatalf("view=%s: %d %s, want 400 %s", v, code, raw, api.ErrCoreBadInput)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha/ready-queue?view=", e.key, nil, nil); code != http.StatusOK || strings.Contains(string(raw), `"view"`) {
		t.Fatalf("an empty view is the default answer: %d %s", code, raw)
	}
	_, outsider := memberUser(t, e, "pf295-outsider", "")
	for _, p := range []string{"alpha", "nope"} {
		dc, draw := e.do(t, "GET", "/api/v1/projects/"+p+"/ready-queue", outsider, nil, nil)
		ic, iraw := e.do(t, "GET", "/api/v1/projects/"+p+"/ready-queue?view=items", outsider, nil, nil)
		if dc == http.StatusOK || dc != ic || string(draw) != string(iraw) {
			t.Fatalf("project %s: default %d %s, items view %d %s: the read gate must match", p, dc, draw, ic, iraw)
		}
	}
}
