package cli

// w286_authoring_skill_codes_test.go (polyforge#286, dev.28 workflow
// management): the authoring skill (workflows/_authoring/SKILL.md) states
// `pf workflows check`'s lint codes exactly as lintCodes holds them —
// each code with its severity and rule — and the authoring layout and the
// high-risk keys check reviews; the routing skill points a person who
// wants to write a workflow at the workflow editor, and a CLI user at the
// bundle-authoring chapter.

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func TestW286AuthoringSkillStatesTheLintCodes(t *testing.T) {
	path := filepath.Join("..", "..", "..", "workflows", "_authoring", "SKILL.md")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("the release ships the authoring skill: %v", err)
	}
	doc := string(raw)
	i := strings.Index(doc, "\n### Lint codes\n")
	if i < 0 {
		t.Fatalf("%s carries no lint code table (### Lint codes)", path)
	}
	got := map[string]lintCode{}
	inTable := false
	for _, line := range strings.Split(doc[i+len("\n### Lint codes\n"):], "\n") {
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
		cells := strings.Split(strings.Trim(line, "|"), "|")
		for k := range cells {
			cells[k] = strings.Trim(strings.TrimSpace(cells[k]), "`")
		}
		if cells[0] == "Code" || strings.HasPrefix(cells[0], "---") {
			continue
		}
		if len(cells) != 4 {
			t.Fatalf("lint code row %q: want | code | severity | rule | meaning |", line)
		}
		got[cells[0]] = lintCode{Severity: cells[1], Rule: cells[2], Meaning: cells[3]}
	}
	var codes []string
	for c := range lintCodes {
		codes = append(codes, c)
	}
	sort.Strings(codes)
	for _, c := range codes {
		g, ok := got[c]
		if !ok {
			t.Errorf("the skill's code table lacks %s", c)
			continue
		}
		if w := lintCodes[c]; g.Severity != w.Severity || g.Rule != w.Rule {
			t.Errorf("%s: the skill says %s/%s, check reports %s/%s", c, g.Severity, g.Rule, w.Severity, w.Rule)
		}
	}
	for c := range got {
		if _, ok := lintCodes[c]; !ok {
			t.Errorf("the skill's code table names %s, which check never reports", c)
		}
	}
	for _, p := range authoringLayout {
		if !strings.Contains(doc, "`"+p+"`") {
			t.Errorf("the skill does not state the layout entry %s", p)
		}
	}
	for _, k := range []string{"hub.verbs", "hub.attrs", "resources.locks", "exclusive", "landing_lock", "human_mergeable", "waivable", "fast_check_proof.command", "facts_proof.command"} {
		if !strings.Contains(doc, "`"+k+"`") {
			t.Errorf("the skill does not name the high-risk key %s", k)
		}
	}
	routing, err := os.ReadFile(filepath.Join("..", "..", "..", "skills", "polyforge", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	var row string
	for _, l := range strings.Split(string(routing), "\n") {
		if strings.HasPrefix(l, "| write a workflow") {
			row = l
		}
	}
	if !strings.Contains(row, "workflow editor") || !strings.Contains(row, "docs/bundles.md") || !strings.Contains(row, "pf workflows check") {
		t.Fatalf("the routing skill routes writing a workflow to the workflow editor and a CLI user to docs/bundles.md: %q", row)
	}
}
