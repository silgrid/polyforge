// carries: .polyforge/verify-scope.conf, .polyforge/capabilities.json

package test

import (
	"strings"
	"testing"
)

var pf89Declared = map[string][]string{
	"host":      {"packages/host"},
	"kernel":    {"packages/kernel"},
	"events":    {"packages/events"},
	"workflow":  {"packages/workflow"},
	"identity":  {"packages/identity"},
	"memory":    {"packages/memory"},
	"files":     {"packages/files"},
	"messaging": {"packages/messaging"},
	"workitem":  {"packages/workitem"},
	"hub":       {"packages/hub"},
	"settings":  {"packages/settings"},
	"workspace": {"packages/workspace"},

	"cli": {"apps/pf"},

	"execution": {"packages/execution"},

	"shared":          {"packages/contract"},
	"session":         {"packages/session"},
	"service":         {"apps/station"},
	"workstation":     {"apps/station", "apps/station/bundle", "apps/hostop"},
	"client-main":     {"apps/desktop/src/main", "apps/desktop/src/preload"},
	"client-renderer": {"apps/desktop", "packages/ui"},
	"android":         {"apps/android"},
	"ios":             {"apps/ios"},
	"go":              {"cmd", "internal"},
	"release":         {"tools/release"},
	"workflows":       {"workflows", "skills"},
}

func TestRepoDeclaresItsComponents(t *testing.T) {
	declaredComponents := map[string][]string{}
	for _, v := range declared(t, "component") {
		name, paths, ok := strings.Cut(v, "|")
		if !ok || declaredComponents[name] != nil {
			t.Fatalf("invalid component %s", v)
		}
		declaredComponents[name] = strings.Split(paths, ",")
	}
	if len(declaredComponents) != len(pf89Declared) {
		t.Fatalf("component set: %v, want %v", declaredComponents, pf89Declared)
	}
	for name, paths := range pf89Declared {
		if got := declaredComponents[name]; strings.Join(got, ",") != strings.Join(paths, ",") {
			t.Errorf("%s: %v, want %v", name, got, paths)
		}
	}
	dir, base := w25e2eFixture(t, map[string]string{".polyforge/verify-scope.conf": w25engShippedConf(t), ".polyforge/capabilities.json": w25engShippedCapabilities(t), "go.mod": "module fixture.test/components\n"})
	for _, d := range projectPlan(t, dir, base, "fast").Diagnostics {
		if strings.Contains(d, "component") || strings.Contains(d, "epic_") {
			t.Errorf("component diagnostic: %s", d)
		}
	}
}
