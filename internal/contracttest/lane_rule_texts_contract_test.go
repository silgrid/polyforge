package test

// lane_rule_texts_contract_test.go: the never-unattended removal item is
// narrowed to removals the work item does not name, and the weak-test rule
// applies only to tests that pin new or changed behaviour (the shared
// principle; a test green before its change is the hand-off gate's replay
// item, which the review recomputes). (The retired lanes' grill and chore
// texts it also pinned were removed.)

import (
	"strings"
	"testing"
)

func TestLaneRuleTextsContract(t *testing.T) {
	const narrowed = "removing features or weakening guarantees the work item does not name"
	if !strings.Contains(w68Flat(t, "docs/concepts.md"), narrowed) {
		t.Error("the concepts page must narrow the never-unattended removal item the same way")
	}
	if !strings.Contains(w68Flat(t, "workflows/_shared/principles.md"), "New-behaviour tests fail on the old code") {
		t.Error("the shared principle must scope the red-first rule to new or changed behaviour")
	}
}
