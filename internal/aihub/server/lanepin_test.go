package server

// A work item's lane pin over HTTP: an installed or a workspace lane by its
// content hash, no version; the sources earlier releases wrote (builtin,
// public) are refused on every write. The first claim backfills an empty
// pin, which is frozen from then on.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestLanePinShapesPatchFreezeAndBackfill(t *testing.T) {
	e := newSrvEnv(t)
	hash := "sha256:" + strings.Repeat("c", 64)
	other := "sha256:" + strings.Repeat("d", 64)
	wantErr := func(what string, status int, body []byte, code string, want int) {
		t.Helper()
		gotCode, _ := reasonOf(body)
		if status != want || gotCode != code {
			t.Fatalf("%s: %d %s, want %d %s\n%s", what, status, gotCode, want, code, body)
		}
	}
	create := func(bundle string, pin *api.LanePin) (int, []byte, api.WorkItem) {
		t.Helper()
		body := map[string]any{"project": "alpha", "goal": "pinned " + bundle, "bundle_name": bundle}
		if pin != nil {
			body["lane_pin"] = pin
		}
		var wi api.WorkItem
		code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, body, &wi)
		return code, raw, wi
	}
	get := func(id string) api.WorkItem {
		t.Helper()
		var wi api.WorkItem
		if code, body := e.do(t, "GET", "/api/v1/work-items/"+id, e.key, nil, &wi); code != http.StatusOK {
			t.Fatalf("get %s: %d %s", id, code, body)
		}
		return wi
	}
	for _, c := range []struct {
		what   string
		bundle string
		pin    api.LanePin
	}{
		{"an installed pin without a hash", "develop", api.LanePin{Source: "installed", Name: "develop"}},
		{"an installed pin with a version", "develop", api.LanePin{Source: "installed", Name: "develop", Version: 1, Hash: hash}},
		{"a workspace pin without a hash", "mine", api.LanePin{Source: "workspace", Name: "mine"}},
		{"a builtin pin (an earlier release's source)", "develop", api.LanePin{Source: "builtin", Name: "develop"}},
		{"a public pin (an earlier release's source)", "demo", api.LanePin{Source: "public", Name: "demo", Version: 1, Hash: hash}},
		{"an unknown source", "demo", api.LanePin{Source: "cloud", Name: "demo", Hash: hash}},
		{"a pin naming another lane", "develop", api.LanePin{Source: "installed", Name: "integrate", Hash: hash}},
	} {
		code, body, _ := create(c.bundle, &c.pin)
		wantErr(c.what, code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	}
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "no bundle", "lane_pin": api.LanePin{Source: "installed", Name: "develop", Hash: hash}}, nil)
	wantErr("a pin without a bundle", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	for _, pin := range []api.LanePin{{Source: "installed", Name: "mine", Hash: hash}, {Source: "workspace", Name: "mine", Hash: hash}} {
		code, body, wi := create("mine", &pin)
		if code != http.StatusCreated || wi.LanePin == nil || *wi.LanePin != pin {
			t.Fatalf("a %s pin: %d %s", pin.Source, code, body)
		}
	}

	// PATCH before the first claim: pin, rename (the pin goes), unpin; never an earlier release's source
	_, _, wi := create("develop", nil)
	patch := func(fields map[string]any) (int, []byte, api.WorkItem) {
		var out api.WorkItem
		code, body := e.do(t, "PATCH", "/api/v1/work-items/"+wi.ID, e.key, fields, &out)
		return code, body, out
	}
	code, body, got := patch(map[string]any{"bundle_name": "demo", "lane_pin": api.LanePin{Source: "installed", Name: "demo", Hash: hash}})
	if code != http.StatusOK || got.LanePin == nil || got.LanePin.Hash != hash {
		t.Fatalf("rebind with a pin: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"bundle_name": "develop"})
	if code != http.StatusOK || got.LanePin != nil {
		t.Fatalf("a rename without a pin keeps the old lane's pin: %d %s", code, body)
	}
	code, body, _ = patch(map[string]any{"lane_pin": api.LanePin{Source: "builtin", Name: "develop"}})
	wantErr("a builtin pin on PATCH", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	code, body, got = patch(map[string]any{"lane_pin": api.LanePin{Source: "installed", Name: "develop", Hash: hash}})
	if code != http.StatusOK || got.LanePin == nil {
		t.Fatalf("pin the current bundle: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"lane_pin": nil})
	if code != http.StatusOK || got.LanePin != nil {
		t.Fatalf("unpin: %d %s", code, body)
	}

	// the first claim backfills an empty pin; afterwards it is frozen
	claim := func(id, session string, pin *api.LanePin) (int, []byte) {
		body := map[string]any{"session_id": session, "machine_id": "m1"}
		if pin != nil {
			body["lane_pin"] = pin
		}
		return e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", e.key, body, nil)
	}
	// an earlier release's host backfills a builtin or public pin: its claim goes on, no pin is written
	for i, old := range []api.LanePin{{Source: "builtin", Name: "demo"}, {Source: "public", Name: "demo", Version: 1, Hash: hash}} {
		_, _, w := create("demo", nil)
		if code, body := claim(w.ID, fmt.Sprintf("s-old-%d", i), &old); code != http.StatusOK {
			t.Fatalf("a first claim backfilling a %s pin: %d %s", old.Source, code, body)
		}
		if got := get(w.ID); got.LanePin != nil {
			t.Fatalf("a %s backfill was written: %+v", old.Source, got.LanePin)
		}
	}
	_, _, bare := create("demo", nil)
	code, body = claim(bare.ID, "s-bad", &api.LanePin{Source: "installed", Name: "demo"})
	wantErr("a first claim with a malformed installed pin", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	if got := get(bare.ID); got.Status != api.StatusReady || got.LanePin != nil {
		t.Fatalf("a refused claim wrote: %+v", got)
	}
	installed := &api.LanePin{Source: api.LaneSourceInstalled, Name: "demo", Hash: hash}
	if code, body := claim(bare.ID, "s-bare", installed); code != http.StatusOK {
		t.Fatalf("a first claim with a pin: %d %s", code, body)
	}
	if got := get(bare.ID); got.LanePin == nil || *got.LanePin != *installed {
		t.Fatalf("the backfilled pin: %+v", got.LanePin)
	}
	code, body = e.do(t, "PATCH", "/api/v1/work-items/"+bare.ID, e.key, map[string]any{"lane_pin": nil}, nil)
	wantErr("a pin after the first claim", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	if !strings.Contains(string(body), "lane_pin") {
		t.Fatalf("the frozen-pin refusal does not name lane_pin: %s", body)
	}

	// a work item claimed first without a pin is never backfilled later
	_, _, late := create("demo", nil)
	if code, body := claim(late.ID, "s-late-1", nil); code != http.StatusOK {
		t.Fatalf("claim: %d %s", code, body)
	}
	if code, body := e.do(t, "POST", "/api/v1/work-items/"+late.ID+"/force-end-session", e.key,
		map[string]string{"reason": "test"}, nil); code != http.StatusOK {
		t.Fatalf("force-end: %d %s", code, body)
	}
	if code, body := claim(late.ID, "s-late-2", &api.LanePin{Source: api.LaneSourceInstalled, Name: "demo", Hash: other}); code != http.StatusOK {
		t.Fatalf("re-claim: %d %s", code, body)
	}
	if got := get(late.ID); got.LanePin != nil {
		t.Fatalf("a later claim backfilled: %+v", got.LanePin)
	}
}
