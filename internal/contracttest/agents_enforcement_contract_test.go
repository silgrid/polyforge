package test

// carries: AGENTS.md, internal/contracttest/agents_enforcement_contract_test.go

// AGENTS.md says, for every rule, what keeps it — a lint, a test, the
// release kit, review, or nothing yet — in its "Rule → enforcement" table.
// A rule without a row, or a row naming a path or a test that is not there,
// is red: a rule that names its guard keeps it.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var (
	agentsRuleRe     = regexp.MustCompile(`(?m)^- \*\*([^*]+?)\.\*\*`)
	agentsBacktickRe = regexp.MustCompile("`([^`]+)`")
	agentsTestNameRe = regexp.MustCompile(`^Test[A-Za-z0-9_]+$`)
)

// agentsEnforcementRows answers the table's rows: rule → the rest of the row.
func agentsEnforcementRows(t *testing.T, agents string) map[string]string {
	t.Helper()
	at := strings.Index(agents, "## Rule → enforcement")
	if at < 0 {
		t.Fatal("AGENTS.md has no \"## Rule → enforcement\" table")
	}
	rows := map[string]string{}
	for _, line := range strings.Split(agents[at:], "\n")[1:] {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "## ") {
			break
		}
		if !strings.HasPrefix(line, "|") || strings.HasPrefix(line, "|---") || strings.HasPrefix(line, "| Rule |") {
			continue
		}
		cells := strings.Split(strings.Trim(line, "|"), "|")
		if len(cells) != 3 {
			t.Errorf("AGENTS.md enforcement row %q: want three cells (rule, kept by, where)", line)
			continue
		}
		rows[strings.TrimSpace(cells[0])] = strings.TrimSpace(cells[1]) + " | " + strings.TrimSpace(cells[2])
	}
	return rows
}

func TestAgentsEnforcementTableCoversEveryRule(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "AGENTS.md"))
	if err != nil {
		t.Fatal(err)
	}
	agents := string(raw)
	rows := agentsEnforcementRows(t, agents)
	rules := agentsRuleRe.FindAllStringSubmatch(agents, -1)
	if len(rules) < 12 {
		t.Fatalf("AGENTS.md lists %d bold rules, fewer than the twelve it carries", len(rules))
	}
	for _, m := range rules {
		if _, ok := rows[m[1]]; !ok {
			t.Errorf("AGENTS.md's rule %q has no row in its enforcement table", m[1])
		}
	}
	for _, need := range []string{"Comments", "Hand-kept lists", "Second occurrence"} {
		if _, ok := rows[need]; !ok {
			t.Errorf("AGENTS.md's enforcement table lacks %q", need)
		}
	}

	// Every path and test name a row cites exists.
	tests := agentsGoTestNames(t, root)
	for rule, rest := range rows {
		for _, m := range agentsBacktickRe.FindAllStringSubmatch(rest, -1) {
			ref := m[1]
			switch {
			case agentsTestNameRe.MatchString(ref):
				if !tests[ref] {
					t.Errorf("AGENTS.md enforcement row %q names the test %s, which no Go test file declares", rule, ref)
				}
			case strings.Contains(ref, "/") && !strings.ContainsAny(ref, " <>*"):
				if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(strings.TrimSuffix(ref, "/")))); err != nil {
					t.Errorf("AGENTS.md enforcement row %q names %s, which does not exist", rule, ref)
				}
			}
		}
	}
}

// agentsGoTestNames answers the names of the Go tests under test/, internal/ and tools/.
func agentsGoTestNames(t *testing.T, root string) map[string]bool {
	t.Helper()
	names := map[string]bool{}
	decl := regexp.MustCompile(`(?m)^func (Test[A-Za-z0-9_]+)\(`)
	for _, dir := range []string{"test", "internal", "tools"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, "_test.go") {
				return err
			}
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			for _, m := range decl.FindAllStringSubmatch(string(b), -1) {
				names[m[1]] = true
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return names
}
