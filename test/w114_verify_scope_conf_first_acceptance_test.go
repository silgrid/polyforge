// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"reflect"
	"strings"
	"testing"
)

func TestVerifyScopeStacklessConfEmitsCommands(t *testing.T) {
	for _, stack := range []string{"", "stack=none\n"} {
		files := map[string]string{".polyforge/verify-scope.conf": stack + "fast_gate=echo FAST\ncheck=first|full|echo first | cat\nfull_command=echo second\ncheck=last|full|echo last\n"}
		if stack != "" {
			files["go.mod"] = "module example.invalid/stackless\n"
		}
		dir, base := w25e2eFixture(t, files)
		w25e2eWrite(t, dir, "a.txt", "changed")
		w25e2eCommit(t, dir, "change")
		for _, tier := range []string{"light", "full"} {
			r := projectPlan(t, dir, base, tier)
			if !reflect.DeepEqual(r.phase(""), []string{"echo FAST", "echo first | cat", "echo second", "echo last"}) || !r.diag("no analyzer") {
				t.Fatalf("stack %q %s: %+v", stack, tier, r)
			}
		}
	}
}
func TestVerifyScopeConfChangedInDiff(t *testing.T) {
	files := w260SelNpmFiles()
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, ".polyforge/verify-scope.conf", w260SelConf+"# new rules\n")
	w25e2eCommit(t, dir, "change rules")
	r := projectPlan(t, dir, base, "full")
	if strings.Join(r.phase("full"), "\n") != "npm run test:e2e:all" {
		t.Fatalf("changed selection rules must force full: %+v", r)
	}
}
