package runtime

// w286_host_catalog_compose_test.go (polyforge#286, option A): the
// dispatch-time composition of a claimed work item takes the Host
// [step_tiers] catalog as a level of every step's chain — a step's tier
// row below the workspace yaml's tier list, the `default` row below the
// yaml project default — and reads the live catalog at every dispatch,
// so a Host reload reaches the next dispatch with no restart and no
// re-claim. The catalog levels record no fallback event (that event is
// an overlay tier's). Expected lists are this fixture's markers.

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/supervise"
)

// w286CatalogLane: fix names the placeholder-only cheap tier (the shipped
// lanes' shape), grill names nothing, release pins its own list.
const w286CatalogLane = `name: demo-bundle
defaults:
  model_candidates: [pi:prov/lane-default]
  tiers: { cheap: [pi:example-gateway/model-cheap] }
steps:
  - { id: grill }
  - { id: fix, model_tier: cheap }
  - { id: release, model_candidates: [pi:prov/glm] }
`

func TestW286DispatchComposesTheLiveHostCatalog(t *testing.T) {
	setGitIdentity(t)
	wfDir := laneBundle(t, w286CatalogLane)
	hub := newFakeHub()
	ws := filepath.Join(t.TempDir(), "ws")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	// the Host's live snapshot: a reload swaps the whole map
	var mu sync.Mutex
	var live map[string][]string
	reload := func(c map[string][]string) { mu.Lock(); live = c; mu.Unlock() }
	sp := &scriptedSpawner{}
	var events []string
	cfg := Config{
		MachineID:     "m-test",
		Mapping:       mappingFor(ws, "proj"),
		DataDir:       filepath.Join(t.TempDir(), "data"),
		AgentStarter:  scriptedEngineStarter(sp),
		MaxRecoveries: 2,
		StepTiers:     func() map[string][]string { mu.Lock(); defer mu.Unlock(); return live },
		EventTap: func(_, kind string, _ map[string]any) {
			if kind == EventStepTierFallback {
				events = append(events, kind)
			}
		},
	}
	r := New(cfg, hub, sp, supervise.NewQueue[protocol.RTMsg](), supervise.NewQueue[protocol.OBMsg]())
	hub.capsuleRepoBase = filepath.Join(r.cfg.DataDir, "capsule-remotes")
	r.cfg.GitRemoteBase = hub.capsuleRepoBase
	r.cfg.WorkflowsDir = wfDir
	writeWorkspaceYaml(t, ws, "")
	if err := r.Start(context.Background(), "wi_w286", StartOpts{}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	j := r.jobOf("wi_w286")
	if j == nil {
		t.Fatal("the claim must run to a live agent")
	}
	want := func(stage string, grill, fix, release []string) {
		t.Helper()
		got := liveCands(t, r, j)
		if !reflect.DeepEqual(got["grill"], grill) || !reflect.DeepEqual(got["fix"], fix) || !reflect.DeepEqual(got["release"], release) {
			t.Fatalf("%s: grill %v fix %v release %v, want %v %v %v", stage, got["grill"], got["fix"], got["release"], grill, fix, release)
		}
	}

	// no catalog: the placeholder tier is undeclared, the lane default governs
	want("no catalog", []string{"pi:prov/lane-default"}, []string{"pi:prov/lane-default"}, []string{"pi:prov/glm"})

	// a Host reload fills the catalog: the next dispatch of the same claim
	// takes the cheap row for fix and the default row for grill; release
	// keeps its own list (a lane step's own list outranks the default row)
	reload(map[string][]string{"cheap": {"pi:host/cheap"}, "default": {"pi:host/main", "claude:host-main"}})
	want("after the reload", []string{"pi:host/main", "claude:host-main"}, []string{"pi:host/cheap"}, []string{"pi:prov/glm"})

	// the workspace's own lists outrank the catalog, read again at dispatch
	writeWorkspaceYaml(t, ws, "steps:\n  proj:\n    default: { models: [pi:ws/default] }\ntiers:\n  proj:\n    cheap: { models: [pi:ws/cheap] }\n")
	want("workspace lists", []string{"pi:ws/default"}, []string{"pi:ws/cheap"}, []string{"pi:prov/glm"})

	// the workspace lists gone, a reload that drops the cheap row: fix
	// continues down the default chain to the catalog's default row
	writeWorkspaceYaml(t, ws, "")
	reload(map[string][]string{"default": {"pi:host/main-2"}})
	want("after the second reload", []string{"pi:host/main-2"}, []string{"pi:host/main-2"}, []string{"pi:prov/glm"})

	if len(events) != 0 {
		t.Fatalf("a catalog level records no step_tier_fallback event (that is an overlay tier's): %v", events)
	}
	if err := r.Stop(context.Background(), "wi_w286", protocol.FinishWrapped); err != nil {
		t.Fatalf("Stop: %v", err)
	}
}
