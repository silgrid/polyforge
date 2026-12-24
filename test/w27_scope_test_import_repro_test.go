// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf, .polyforge/capabilities.json

package test

import (
	"slices"
	"strings"
	"testing"
)

func TestScopedSelectionIncludesTestOnlyImporters(t *testing.T) {
	files := map[string]string{
		"go.mod":                                   "module fixture.test/w27\n\ngo 1.21\n",
		"internal/polyforge/runtime/runtime.go":    "package runtime\n\nfunc Value() int { return 1 }\n",
		"internal/common/bar/bar.go":               "package bar\n\nimport \"fixture.test/w27/internal/polyforge/runtime\"\n\nfunc Bar() int { return runtime.Value() }\n",
		"internal/polyforge/driver/driver.go":      "package driver\n\nfunc Name() string { return \"driver\" }\n",
		"internal/polyforge/driver/driver_test.go": "package driver\n\nimport (\n\t\"testing\"\n\n\t_ \"fixture.test/w27/internal/polyforge/runtime\"\n)\n\nfunc TestDriverImportsRuntime(t *testing.T) {}\n",
	}
	files[".polyforge/verify-scope.conf"] = w25engShippedConf(t)
	files[".polyforge/capabilities.json"] = w25engShippedCapabilities(t)
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "internal/polyforge/runtime/runtime.go", "package runtime\n\nfunc Value() int { return 2 }\n")
	w25e2eCommit(t, dir, "change runtime")
	r := projectPlan(t, dir, base, "light")
	want := "GOWORK=off go test -count=1 ./internal/common/bar ./internal/polyforge/driver ./internal/polyforge/runtime"
	scoped := r.phase("scoped")
	// The rest of the phase is what the shipped conf declares for these paths.
	tests := slices.DeleteFunc(slices.Clone(scoped), func(c string) bool { return !strings.HasPrefix(c, "GOWORK=off go test ") })
	specs := slices.Contains(scoped, `GOWORK=off go run ./tools/affected-specs -run -base "`+base+`"`)
	if got := strings.Join(tests, "\n"); r.full() || got != want || !specs {
		t.Fatalf("changed package and both its normal and test-only importers: %s", strings.Join(scoped, "\n"))
	}
}
