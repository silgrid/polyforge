// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts
package test

import (
	"reflect"
	"testing"
)

func w403GoFiles(conf string) map[string]string {
	return map[string]string{
		"go.mod":                       "module fixture.test/w403\n\ngo 1.21\n",
		"a/a.go":                       "package a\n\nfunc A() int { return 1 }\n",
		"a/a_test.go":                  "package a\n\nimport \"testing\"\n\nfunc TestA(t *testing.T) { _ = A() }\n",
		"b/b.go":                       "package b\n\nfunc B() int { return 2 }\n",
		"b/b_test.go":                  "package b\n\nimport \"testing\"\n\nfunc TestB(t *testing.T) { _ = B() }\n",
		".polyforge/verify-scope.conf": conf,
	}
}

const w403GoConf = `stack=go
fast_gate=echo FAST
check=e2e-all|full|cd sub && npm run test:e2e:all
full_command=echo FULL-TWO
rerun=e2e-all|cd sub && npm run test:e2e:all -- {unit}
rerun=e2e-all|echo second {unit}
rerun=full-1|no placeholder here
rerun=nosuch|echo {unit}
rerun=malformed
forced_full=a/*
module_root=a
module_root=b
`

func TestScopeEngineLightIgnoresForcedFullAndSpanningRoots(t *testing.T) {
	dir, base := w25e2eFixture(t, w403GoFiles(w403GoConf+"forced_full=a/*\nmodule_root=a\nmodule_root=b\n"))
	for _, name := range []string{"a", "b"} {
		w25e2eWrite(t, dir, name+"/extra.go", "package "+name+"\n")
	}
	w25e2eCommit(t, dir, "both roots")
	if r := projectPlan(t, dir, base, "full"); !r.full() {
		t.Fatalf("full: %+v", r)
	}
	r := projectPlan(t, dir, base, "light")
	if r.full() || !reflect.DeepEqual(r.phase("scoped"), []string{"GOWORK=off go test -count=1 ./a ./b"}) {
		t.Fatalf("light: %+v", r)
	}
}
func TestScopeEngineLightKeepsStackFallbacks(t *testing.T) {
	dir, base := w25e2eFixture(t, w403GoFiles(w403GoConf))
	w25e2eWrite(t, dir, "go.mod", "module fixture.test/w403\n\ngo 1.22\n")
	w25e2eCommit(t, dir, "manifest")
	if r := projectPlan(t, dir, base, "light"); !r.full() || !r.diag("go configuration changed") {
		t.Fatalf("manifest change must force full: %+v", r)
	}
}
