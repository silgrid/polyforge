package stepscripts

// hubpool_test.go: the work items the integrate lane's collect reads
// through the step's hub when no --pool is named — the reads `pf step hub
// list` / `get` it makes, what it takes a refusal for, and the batch on the
// hub's items exactly as on the same items written to a file.

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// fakeHubReads answers `pf step hub list/get` from work items (a list
// narrowed by --bundle, --status and --attr path=value, as aihub narrows
// it), recording every call.
type fakeHubReads struct {
	mu    sync.Mutex
	items []map[string]any
	calls []string
	fail  error
}

// TestIntegrateCollectReadsThePoolThroughTheHub: collect without --pool
// takes the batch from the hub's reads — the same batch as from the same
// work items in a file. A capsule naming no project or lane, or a hub that
// refuses, is exit 2 naming why.
func TestIntegrateCollectReadsThePoolThroughTheHub(t *testing.T) {
	f := newBatchFixture(t)
	mA := f.land("wi_a", "p#1", map[string]string{"pkg/a.go": "package pkg\n"})
	f.land("wi_b", "p#2", map[string]string{"pkg/b.go": "package pkg\n"})
	prev := map[string]any{"id": "wi_prev", "slug": "p#99", "seq": 99, "status": "wrapped", "bundle_name": "integrate",
		"attrs": map[string]any{"integration_batch": map[string]any{"result": "green", "branch": "main", "main": map[string]any{"app": mA}}}}
	pool := f.pool(prev)
	if exit, _, errb := f.collect(pool); exit != 0 {
		t.Fatalf("collect from the file: %d\n%s", exit, errb)
	}
	fromFile := readResult(t, f.art("batch.json"))
	var items []map[string]any
	raw := []byte(fileIn(t, f.dir, "artifacts/integrate/pool.json"))
	if err := json.Unmarshal(raw, &items); err != nil {
		t.Fatal(err)
	}
	h := &fakeHubReads{items: items}
	exit, _, errb := invokeScript(t, NameIntegrate, []string{"collect", "--capsule", f.dir, "--json", "--out", f.art("batch.json")}, batchEnv(), newFakeRuntime(t), h)
	if exit != 0 {
		t.Fatalf("collect through the hub: %d\n%s", exit, errb)
	}
	var dh, df collectDetails
	detailsOf(t, readResult(t, f.art("batch.json")), &dh)
	detailsOf(t, fromFile, &df)
	dh.TakenAt, df.TakenAt = "", ""
	gh, _ := json.Marshal(dh)
	gf, _ := json.Marshal(df)
	if string(gh) != string(gf) {
		t.Fatalf("the batch through the hub differs from the batch on the same items' file:\n hub %s\nfile %s", gh, gf)
	}
	if dh.Previous != "p#99" || dh.LandingCount != 1 {
		t.Fatalf("the hub's items carried the previous batch: %s", gh)
	}
	if got := strings.Join(h.calls, " | "); !strings.HasPrefix(got, "get wi_batch | list --bundle integrate --limit 200 | list --status wrapped --attr integration.state=landed --limit 1000 | list --attr known_red.branch=main --limit 500 | get p#2") {
		t.Fatalf("the hub's reads: %s", got)
	}
	// the capsule names no lane: nothing can be read
	writeFile(t, f.dir, "capsule.json", `{"work_item_id":"wi_batch","project":"p"}`)
	exit, _, _ = invokeScript(t, NameIntegrate, []string{"collect", "--capsule", f.dir, "--json", "--out", f.art("batch.json")}, batchEnv(), newFakeRuntime(t), h)
	if res := readResult(t, f.art("batch.json")); exit != 2 || !strings.Contains(res.Summary, "names no project and lane") {
		t.Fatalf("a capsule without its lane: exit %d %q", exit, res.Summary)
	}
	// the hub refuses: not judged, the refusal named
	f.pool()
	h.fail = &api.Error{Code: api.ErrDaemonHubUnavailable, Detail: "aihub unreachable: dial tcp"}
	exit, _, _ = invokeScript(t, NameIntegrate, []string{"collect", "--capsule", f.dir, "--json", "--out", f.art("batch.json")}, batchEnv(), newFakeRuntime(t), h)
	if res := readResult(t, f.art("batch.json")); exit != 2 || !strings.Contains(res.Summary, "aihub unreachable") || !strings.Contains(res.Summary, "through the step's hub") {
		t.Fatalf("a hub refusal: exit %d %q", exit, res.Summary)
	}
}
