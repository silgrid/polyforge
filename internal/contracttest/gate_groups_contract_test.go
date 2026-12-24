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

// TestGateGroupsRepoDeclaration pins this repository's own declaration: the
// full tier is the local gate through its host wrapper, with no group lines
// of its own.
func TestGateGroupsRepoDeclaration(t *testing.T) {
	root := v1Root(t)
	full, groups, order, parallel := gateGroupsConf(t, root)
	if len(full) != 1 || full[0] != "full-1" {
		t.Fatalf("the full tier must carry one full_command= line (the local gate wrapper), got %d: %v", len(full), full)
	}
	if len(groups) != 0 {
		t.Fatalf("the local gate runs its own groups; no group= binding may be declared, got %v (declared in order %v)", groups, order)
	}
	if parallel != "" {
		t.Fatalf("full_parallel must stay undeclared, got %q", parallel)
	}
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatal(err)
	}
	conf := string(raw)
	for _, want := range []string{"full_command=bash tools/gate/run.sh", "host=full-1", "exclusive=full-1"} {
		if !strings.Contains(conf, want) {
			t.Fatalf("verify-scope.conf must declare %q", want)
		}
	}
	if strings.Contains(conf, "full-2") {
		t.Fatalf("verify-scope.conf must not keep the retired full-2 declaration")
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
		{".polyforge/verify-scope.conf", []string{"full_command=bash tools/gate/run.sh", "host=full-1"}},
	} {
		text := flat(c.rel)
		for _, want := range c.wants {
			if !strings.Contains(text, want) {
				t.Fatalf("%s must carry %q (polyforge#244: the full gate's declared groups)", c.rel, want)
			}
		}
	}
}
