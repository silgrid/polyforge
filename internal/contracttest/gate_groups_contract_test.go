// carries: .polyforge/verify-scope.conf, docs/reference/config.md, docs/contributing.md

package test

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// gateGroupsConf reads the repository's own verification-bar declarations:
// the full-phase command names in file order (anonymous full_command= lines
// are named full-<i>), the group= bindings in file order and the declared
// full_parallel ("" = undeclared).
func gateGroupsConf(t *testing.T, root string) (full []string, groups map[string][]string, order []string, parallel string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatalf(".polyforge/verify-scope.conf must exist: %v", err)
	}
	groups = map[string][]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch key {
		case "full_command":
			full = append(full, "full-"+strconv.Itoa(len(full)+1))
		case "group":
			name, target, ok := strings.Cut(val, "|")
			if !ok {
				t.Fatalf("group= without the <name>|<full-N|command> shape: %q", line)
			}
			if _, seen := groups[name]; !seen {
				order = append(order, name)
			}
			groups[name] = append(groups[name], strings.TrimSpace(target))
		case "full_parallel":
			parallel = strings.TrimSpace(val)
		}
	}
	return full, groups, order, parallel
}

// TestGateGroupsRepoDeclaration pins this repository's own grouping: the
// owner's Go group over the full tail, nothing else.
func TestGateGroupsRepoDeclaration(t *testing.T) {
	root := v1Root(t)
	full, groups, order, parallel := gateGroupsConf(t, root)
	if len(full) != 2 {
		t.Fatalf("the full tail must carry 2 full_command= lines (the Go unit packages and the acceptance harness), got %d: %v", len(full), full)
	}
	want := map[string][]string{
		"go": {"full-1", "full-2"},
	}
	for name, targets := range want {
		if strings.Join(groups[name], ",") != strings.Join(targets, ",") {
			t.Fatalf("group %q binds %v, want %v", name, groups[name], targets)
		}
	}
	if len(groups) != len(want) {
		t.Fatalf("want exactly the go group, got %v (declared in order %v)", groups, order)
	}
	// The dependency audit is the engine's own appended command: no group
	// line may claim it (it runs serially after the groups).
	for name, targets := range groups {
		for _, target := range targets {
			if target == "audit" || strings.HasPrefix(target, "audit-") {
				t.Fatalf("group %q binds the engine's dependency audit %q: the audit runs serially after the groups", name, target)
			}
		}
	}
	if parallel != "" {
		t.Fatalf("full_parallel must stay undeclared so the default 2 applies, got %q", parallel)
	}
}

// TestGateGroupsDocsContract pins the documents the change reaches, each
// carrying the same contract in the same words.
func TestGateGroupsDocsContract(t *testing.T) {
	root := v1Root(t)
	flat := func(rel string) string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("%s must exist: %v", rel, err)
		}
		return strings.Join(strings.Fields(string(raw)), " ")
	}
	for _, c := range []struct {
		rel   string
		wants []string
	}{
		{"docs/reference/config.md", []string{
			"| `group` |", "| `full_parallel` |",
			"Bind a full-phase command to a named group.",
			"Requested parallelism for declared groups; use 1 for serial execution.",
			"Scheduling metadata does not change the evidence owed.",
		}},
		{"docs/contributing.md", []string{"group=", "full_parallel="}},
		{".polyforge/verify-scope.conf", []string{"full_parallel= is left undeclared", "the default 2 applies"}},
	} {
		text := flat(c.rel)
		for _, want := range c.wants {
			if !strings.Contains(text, want) {
				t.Fatalf("%s must carry %q (polyforge#244: the full gate's declared groups)", c.rel, want)
			}
		}
	}
}
