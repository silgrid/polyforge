// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import "testing"

func TestScopeEngineAcceptsTheReplayRuleKey(t *testing.T) {
	dir, base := w25e2eFixture(t, map[string]string{".polyforge/verify-scope.conf": "stack=none\nfast_gate=echo fast\nnot_runnable_rule=docs/*\n"})
	r := projectPlan(t, dir, base, "fast")
	if r.diag("not_runnable_rule") || len(r.Commands) != 1 || r.Commands[0].script() != "echo fast" {
		t.Fatalf("reader split: %+v", r)
	}
}
