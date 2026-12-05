package workflow

// w286_authoring_skill_test.go (polyforge#286, dev.28 workflow
// management): the authoring skill the workflow editor's AI session runs
// on (workflows/_authoring/SKILL.md, shipped with the lanes) states the
// lane and step keys exactly as the registry holds them, stays
// project-neutral, and is no lane: the lane set never lists a
// `_`-prefixed directory.

import (
	"os"
	"strings"
	"testing"
)

const authoringSkill = "../../../workflows/_authoring/SKILL.md"

// skillTableKeys answers the first-column keys (backquotes stripped) of
// the first table under heading in doc.
func skillTableKeys(t *testing.T, doc, heading string) []string {
	t.Helper()
	i := strings.Index(doc, "\n"+heading+"\n")
	if i < 0 {
		t.Fatalf("%s carries no %q section", authoringSkill, heading)
	}
	var keys []string
	inTable := false
	for _, line := range strings.Split(doc[i+len(heading)+2:], "\n") {
		if strings.HasPrefix(line, "#") {
			break
		}
		if !strings.HasPrefix(line, "|") {
			if inTable {
				break
			}
			continue
		}
		inTable = true
		cell := strings.TrimSpace(strings.Split(strings.Trim(line, "|"), "|")[0])
		if cell == "Key" || strings.HasPrefix(cell, "---") {
			continue
		}
		keys = append(keys, unquote(cell))
	}
	if len(keys) == 0 {
		t.Fatalf("%s: the %q table is empty", authoringSkill, heading)
	}
	return keys
}

func TestW286AuthoringSkillMatchesTheRegistry(t *testing.T) {
	raw, err := os.ReadFile(authoringSkill)
	if err != nil {
		t.Fatalf("the release ships the authoring skill beside the lanes: %v", err)
	}
	doc := string(raw)
	front, body, ok := SplitFrontmatter(raw)
	if !ok || !strings.Contains(string(front), "name: workflow-authoring") || !strings.Contains(string(front), "description: ") || strings.TrimSpace(string(body)) == "" {
		t.Fatalf("%s needs a frontmatter (name: workflow-authoring, a description) and a body", authoringSkill)
	}
	sameKeys(t, "### Lane keys", skillTableKeys(t, doc, "### Lane keys"), sortedKeys(laneKeys))
	sameKeys(t, "### Step keys", skillTableKeys(t, doc, "### Step keys"), sortedKeys(stepKeys))
	// workflow rules stay project-neutral: no product component and no
	// built-in lane is named in a skill every workspace's lanes are written with
	lower := strings.ToLower(doc)
	for _, w := range []string{"polyforge", "aihub", "pi web", "pi-web", "develop", "integrate", "micro"} {
		if strings.Contains(lower, w) {
			t.Errorf("%s names %q: the authoring skill is project-neutral", authoringSkill, w)
		}
	}
	dirs, err := LaneDirs("../../../workflows")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range dirs {
		if strings.HasSuffix(d, "_authoring") {
			t.Fatalf("the authoring skill's directory is no lane, yet the lane set lists %s", d)
		}
	}
}
