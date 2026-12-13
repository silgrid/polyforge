// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"reflect"
	"strings"
	"testing"
)

func TestScopeEngineZeroConfigTestPackageStaysOrdinary(t *testing.T) {
	files := w25e2eGoModule("fixture.test/app")
	files["test/foo_test.go"] = "package test\nimport _ \"fixture.test/app/leaf\"\n"
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "leaf/leaf.go", "package leaf\n")
	w25e2eCommit(t, dir, "change leaf")
	r := projectPlan(t, dir, base, "light")
	if !reflect.DeepEqual(r.phase("scoped"), []string{"GOWORK=off go test -count=1 ./app ./leaf ./test"}) {
		t.Fatalf("no go_harness: %+v", r)
	}
}
func TestScopeEngineNpmGenericDefaults(t *testing.T) {
	files := map[string]string{"package.json": `{"scripts":{"lint":"eslint .","test":"node test"}}`, "tsconfig.json": "{}", "e2e/a.mjs": "// carries: src/*\n"}
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "src/a.js", "export const a=1")
	w25e2eCommit(t, dir, "change")
	r := projectPlan(t, dir, base, "light")
	if !reflect.DeepEqual(r.phase(""), []string{"npm ci", "npm run lint", "node_modules/.bin/tsc --noEmit", "npm test", "node e2e/a.mjs"}) {
		t.Fatalf("npm defaults: %+v", r)
	}
	w25e2eWrite(t, dir, "package.json", files["package.json"]+"\n")
	w25e2eCommit(t, dir, "manifest")
	if r := projectPlan(t, dir, base, "light"); !r.full() || !strings.Contains(r.joined(), "node e2e/a.mjs") {
		t.Fatalf("changed manifest: %+v", r)
	}
}
