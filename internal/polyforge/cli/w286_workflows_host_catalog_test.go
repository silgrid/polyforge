package cli

// w286_workflows_host_catalog_test.go (polyforge#286, option A): the two
// no-work-item faces of the resolution chain — `pf workflows --cwd`'s
// effective chains and `pf doctor`'s workspace yaml row — resolve through
// the same chain a dispatch does, the Host [step_tiers] catalog included:
// a step's tier row below the workspace's tier list, the `default` row
// below the project default; the task lane takes the same `default` row
// below its task key and project default. Expected chains are this
// fixture's markers.

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

func TestW286WorkflowsEffectiveChainsReadTheHostCatalog(t *testing.T) {
	f := newWfFixture(t, "steps:\n  alpha:\n    default: { models: [pi:ws-default] }\ntiers:\n  alpha:\n    cheap: { models: [pi:ws-cheap] }\n")
	writeLane(t, f.workflowsDir, "tiered", "name: tiered\ndefaults:\n  model_candidates: [pi:tl-default]\n  tiers:\n    cheap: [pi:example-gateway/model-cheap]\nsteps:\n"+
		"  - id: sync\n    model_tier: cheap\n  - id: build\n")
	cliToml := filepath.Join(f.env["XDG_CONFIG_HOME"], "polyforge", "cli.toml")
	raw, err := os.ReadFile(cliToml)
	if err != nil {
		t.Fatal(err)
	}
	catalog := "\n[step_tiers]\ndefault = [\"pi:host-main\", \"claude:host-main\"]\ncheap = [\"pi:host-cheap\"]\n"
	if err := os.WriteFile(cliToml, append(raw, []byte(catalog)...), 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := runPf(t, f.env, "--json", "workflows", "--cwd", f.ws)
	if code != 0 {
		t.Fatalf("pf workflows exited %d: %s", code, stderr)
	}
	doc := decodeWorkflows(t, stdout)
	if doc.Reason != "" {
		t.Fatalf("no degradation expected: %q", doc.Reason)
	}
	tiered := findBundle(doc, "tiered")
	if tiered == nil || len(tiered.Steps) != 2 {
		t.Fatalf("the tiered lane must be listed: %+v", doc.Bundles)
	}
	check := func(what string, got map[string]effectiveChain, want map[string]effectiveChain) {
		t.Helper()
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s effective %+v, want %+v", what, got, want)
		}
	}
	check("tiered sync", tiered.Steps[0].Effective, map[string]effectiveChain{
		"alpha": {Models: []string{"pi:ws-cheap"}, From: "tiers.alpha.cheap.models"},
		"beta":  {Models: []string{"pi:host-cheap"}, From: "step_tiers.cheap"},
	})
	check("tiered build", tiered.Steps[1].Effective, map[string]effectiveChain{
		"alpha": {Models: []string{"pi:ws-default"}, From: "steps.alpha.default.models"},
		"beta":  {Models: []string{"pi:host-main", "claude:host-main"}, From: "step_tiers.default"},
	})
	check("tiered defaults", tiered.Defaults.Effective, map[string]effectiveChain{
		"alpha": {Models: []string{"pi:ws-default"}, From: "steps.alpha.default.models"},
		"beta":  {Models: []string{"pi:host-main", "claude:host-main"}, From: "step_tiers.default"},
	})
	// a lane step's own list still outranks the catalog's default row; a
	// step without one reaches it below the project default
	ff := findBundle(doc, "feature-full")
	if got := ff.Steps[0].Effective["beta"]; got.From != "bundle feature-full step grill model_candidates" {
		t.Fatalf("grill keeps its own list over the catalog default: %+v", got)
	}
	if got := ff.Steps[1].Effective["beta"]; got.From != "step_tiers.default" {
		t.Fatalf("spec names no list: the catalog default governs over the lane default: %+v", got)
	}
	// the task lane takes the same default-chain tail: alpha's yaml
	// default, beta (no task/default list) the catalog's default row
	check("task", doc.Task, map[string]effectiveChain{
		"alpha": {Models: []string{"pi:ws-default"}, From: "steps.alpha.default.models"},
		"beta":  {Models: []string{"pi:host-main", "claude:host-main"}, From: "step_tiers.default"},
	})
}

// The doctor's workspace yaml row resolves through the catalog too: a
// placeholder the lanes ship is no finding once the Host catalog's
// default row governs the steps it would have reached.
func TestW286DoctorPlaceholderRowReadsTheHostCatalog(t *testing.T) {
	wf := t.TempDir()
	writeLane(t, wf, "autopilot", "defaults:\n  model_candidates: [pi:example-claude/claude-opus-5]\n  tiers:\n    cheap: [pi:example-gateway/model-cheap]\nsteps:\n"+
		"  - id: sync\n    model_tier: cheap\n"+
		"  - id: work\n")
	ws := t.TempDir()
	plan, err := mapping.Build([]mapping.Entry{{Workspace: ws, Projects: []string{"p"}}})
	if err != nil {
		t.Fatal(err)
	}
	st, detail, _ := workspaceYamlCheck(plan, nil, nil, wf, true)
	if st != "warn" || !strings.Contains(detail, "p/autopilot/sync") || !strings.Contains(detail, "p/autopilot/work") || !strings.Contains(detail, "step_tiers.default") {
		t.Fatalf("no catalog: both steps run on a placeholder, and the hint names the catalog: %s %s", st, detail)
	}
	// only the cheap row: work still reaches the lane's placeholder default
	st, detail, _ = workspaceYamlCheck(plan, nil, map[string][]string{"cheap": {"pi:host/cheap"}}, wf, true)
	if st != "warn" || strings.Contains(detail, "p/autopilot/sync") || !strings.Contains(detail, "p/autopilot/work") {
		t.Fatalf("the cheap row governs sync, work still warns: %s %s", st, detail)
	}
	// the default row: no step resolves to a placeholder
	st, detail, _ = workspaceYamlCheck(plan, nil, map[string][]string{"default": {"pi:host/main"}}, wf, true)
	if st != "pass" || strings.Contains(detail, "placeholder") {
		t.Fatalf("the catalog's default row governs both steps: %s %s", st, detail)
	}
}

// The doctor's `step tiers catalog` row under the catalog's new role:
// `default` serves every step without a tier, so it is never reported as
// a tier no installed lane declares; another undeclared tier still is.
func TestW286CatalogRowNeverCallsDefaultUndeclared(t *testing.T) {
	catalog := "\n[step_tiers]\ndefault = [\"pi:covered\"]\nextra = [\"pi:covered\"]\n"
	yaml := "steps:\n  polyforge:\n    fix: { models: [pi:covered] }\n"
	lanes := "defaults:\n  model_candidates: [pi:lane-default]\nsteps:\n  - { id: fix }\n"
	_, _, doc := doctorStatus(t, w85bCatalogEnv(t, catalog, yaml, lanes), "--json", "doctor")
	st, detail := doctorFind(t, doc, "step tiers catalog")
	if st != "pass" || !strings.Contains(detail, "no installed lane declares (information only, never a warn): extra") || strings.Contains(detail, "default") {
		t.Fatalf("default is the tier of every step without one, never undeclared; extra still is: %s %q", st, detail)
	}
}
