package server

import (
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
		{"an installed pin", "develop", api.LanePin{Source: "installed", Name: "develop", Hash: hash}},
		{"a factory pin without a version", "develop", api.LanePin{Source: "factory", Name: "develop", Hash: hash}},
		{"a registry pin without a version", "mine", api.LanePin{Source: "registry", Name: "mine", Hash: hash}},
		{"a negative version", "mine", api.LanePin{Source: "registry", Name: "mine", Version: -1, Hash: hash}},
		{"a versioned workspace", "mine", api.LanePin{Source: "workspace", Name: "mine", Version: 1, Hash: hash}},
		{"a factory pin without a hash", "develop", api.LanePin{Source: "factory", Name: "develop", Version: 1}},
		{"an installed pin without a hash", "develop", api.LanePin{Source: "installed", Name: "develop"}},
		{"an installed pin with a version", "develop", api.LanePin{Source: "installed", Name: "develop", Version: 1, Hash: hash}},
		{"a workspace pin without a hash", "mine", api.LanePin{Source: "workspace", Name: "mine"}},
		{"a builtin pin (an earlier release's source)", "develop", api.LanePin{Source: "builtin", Name: "develop"}},
		{"a public pin (an earlier release's source)", "demo", api.LanePin{Source: "public", Name: "demo", Version: 1, Hash: hash}},
		{"an unknown source", "demo", api.LanePin{Source: "cloud", Name: "demo", Hash: hash}},
		{"a pin naming another lane", "develop", api.LanePin{Source: "factory", Name: "integrate", Version: 1, Hash: hash}},
	} {
		code, body, _ := create(c.bundle, &c.pin)
		wantErr(c.what, code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	}
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "no bundle", "lane_pin": api.LanePin{Source: "workspace", Name: "develop", Hash: hash}}, nil)
	wantErr("a pin without a bundle", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	for _, pin := range []api.LanePin{
		{Source: "factory", Name: "mine", Version: 2, Hash: hash},
		{Source: "registry", Name: "mine", Version: 3, Hash: hash},
		{Source: "workspace", Name: "mine", Hash: hash},
	} {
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
	code, body, got := patch(map[string]any{"bundle_name": "demo", "lane_pin": api.LanePin{Source: "registry", Name: "demo", Version: 3, Hash: hash}})
	if code != http.StatusOK || got.LanePin == nil || got.LanePin.Hash != hash {
		t.Fatalf("rebind with a pin: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"bundle_name": "develop"})
	if code != http.StatusOK || got.LanePin != nil {
		t.Fatalf("a rename without a pin keeps the old lane's pin: %d %s", code, body)
	}
	code, body, _ = patch(map[string]any{"lane_pin": api.LanePin{Source: "builtin", Name: "develop"}})
	wantErr("a builtin pin on PATCH", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	code, body, got = patch(map[string]any{"lane_pin": api.LanePin{Source: "factory", Name: "develop", Version: 1, Hash: hash}})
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
	_, _, bare := create("demo", nil)
	code, body = claim(bare.ID, "s-bad", &api.LanePin{Source: "builtin", Name: "demo"})
	wantErr("a first claim with an earlier release's pin", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	if got := get(bare.ID); got.Status != api.StatusReady || got.LanePin != nil {
		t.Fatalf("a refused claim wrote: %+v", got)
	}
	original := &api.LanePin{Source: "registry", Name: "demo", Version: 2, Hash: hash}
	if code, body := claim(bare.ID, "s-bare", original); code != http.StatusOK {
		t.Fatalf("a first claim with a pin: %d %s", code, body)
	}
	if got := get(bare.ID); got.LanePin == nil || *got.LanePin != *original {
		t.Fatalf("the backfilled pin: %+v", got.LanePin)
	}
	code, body = e.do(t, "PATCH", "/api/v1/work-items/"+bare.ID, e.key, map[string]any{"lane_pin": nil}, nil)
	wantErr("a pin after the first claim", code, body, api.ErrCoreBadInput, http.StatusBadRequest)
	if !strings.Contains(string(body), "lane_pin") {
		t.Fatalf("the frozen-pin refusal does not name lane_pin: %s", body)
	}

	if code, body := e.do(t, "POST", "/api/v1/work-items/"+bare.ID+"/force-end-session", e.key,
		map[string]string{"reason": "switch machines"}, nil); code != http.StatusOK {
		t.Fatalf("force-end: %d %s", code, body)
	}
	if code, body := claim(bare.ID, "s-next", original); code != http.StatusOK {
		t.Fatalf("take over: %d %s", code, body)
	}
	if got := get(bare.ID); got.LanePin == nil || *got.LanePin != *original {
		t.Fatalf("takeover changed the frozen pin: %+v", got.LanePin)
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
	if code, body := claim(late.ID, "s-late-2", &api.LanePin{Source: "factory", Name: "demo", Version: 1, Hash: other}); code != http.StatusOK {
		t.Fatalf("re-claim: %d %s", code, body)
	}
	if got := get(late.ID); got.LanePin != nil {
		t.Fatalf("a later claim backfilled: %+v", got.LanePin)
	}
}
