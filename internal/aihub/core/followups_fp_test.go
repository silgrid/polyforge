package core

import "testing"

func TestFollowupFingerprint(t *testing.T) {
	for in, want := range map[string]string{
		"F1 retry budget is not logged":                                    "retry-budget-is-not-logged",
		"F3 flaky e2e on slow hosts":                                       "flaky-e2e-on-slow-hosts",
		"- demo#42 Retry budget, is NOT logged!":                           "retry-budget-is-not-logged",
		"1. f2: doc table misses the new --flag (see the generated table)": "doc-table-misses-the-new-flag-see-the",
		"2) f1 f2: demo#3 one":                                             "one",
		"* 迁移导出漏 CLAUDE.md":                                                "迁移导出漏-claudemd",
		"!!!":                                                              "",
		"f12":                                                              "",
	} {
		if got := FollowupFingerprint(in); got != want {
			t.Errorf("FollowupFingerprint(%q) = %q, want %q", in, got, want)
		}
	}
}
