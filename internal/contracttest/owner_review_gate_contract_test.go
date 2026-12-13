package test

import (
	"strings"
	"testing"
)

func ownerReviewFlat(s string) string { return strings.Join(strings.Fields(s), " ") }

func TestOwnerReviewDocsNameTheGate(t *testing.T) {
	for _, rel := range []string{
		"docs/concepts.md",
		"docs/bundles.md",
		"docs/user-guide.md",
		"docs/design/polyforge-vnext/01-workflow-skills.md",
		"docs/design/polyforge-vnext/reference.md",
	} {
		if !strings.Contains(w149CarrierRead(t, rel), "owner-review") {
			t.Errorf("%s does not describe the owner-review gate", rel)
		}
	}
	for _, rel := range []string{
		"docs/design/polyforge-vnext/01-workflow-skills.md",
		"docs/design/polyforge-vnext/reference.md",
	} {
		if !strings.Contains(w149CarrierRead(t, rel), "`owner_review`") {
			t.Errorf("%s does not name the owner_review shared fragment", rel)
		}
	}
}

// the routing skill keeps the deliver question human-only, so a session
// agent never answers the owner-review question in the owner's place (the
// micro resolved-conflict question went with micro's daemon sync, workflow
// contract 2)
func TestOwnerReviewQuestionIsHumanOnlyInTheSkill(t *testing.T) {
	skill := ownerReviewFlat(w149CarrierRead(t, "skills/polyforge/SKILL.md"))
	if !strings.Contains(skill, "never resolve the publish step's owner-review park yourself: it is human-only") {
		t.Errorf("skills/polyforge/SKILL.md does not make publish-owner-review human-only")
	}
	intent := ownerReviewFlat(w149CarrierRead(t, "skills/polyforge/verbs/execute-intent.md"))
	if !strings.Contains(intent, "step's owner-review park is human-only") {
		t.Errorf("skills/polyforge/verbs/execute-intent.md does not make publish-owner-review human-only")
	}
	ship := ownerReviewFlat(w149CarrierRead(t, "skills/polyforge/verbs/ship.md"))
	for _, want := range []string{
		"item for the **human-only** owner review before any merge",
		`pf answer <id> --text "过目通过"`,
		`pf answer <id> --text "不通过: <what to change>"`,
		"Only a human resumes this park — never answer it on the user's behalf or on your own. 过目通过 is not a merge decision",
		"the work item declared no owner-review artifact or the owner answered 过目通过",
	} {
		if !strings.Contains(ship, want) {
			t.Errorf("skills/polyforge/verbs/ship.md lacks %q", want)
		}
	}
}
