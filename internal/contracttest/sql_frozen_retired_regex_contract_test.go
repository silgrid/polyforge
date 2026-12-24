// carries: .polyforge/deploy.sh, tools/release/lib/aihub-build.sh, internal/aihub/migrate.go, tools/gate/groups.tsv, tools/gate/lib/sql-frozen.sh

package test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// sqlFrozenVersionRegexes returns every regex literal starting with ^v2\.
// in text, stopping at whitespace or a shell/Go string delimiter.
func sqlFrozenVersionRegexes(text string) []string {
	const prefix = `^v2\.`
	var out []string
	for i := 0; ; {
		j := strings.Index(text[i:], prefix)
		if j < 0 {
			return out
		}
		start := i + j
		end := start + len(prefix)
		for end < len(text) && !strings.ContainsRune(" \t\r\n'`\"/", rune(text[end])) {
			end++
		}
		out = append(out, text[start:end])
		i = end
	}
}

// TestSQLFrozenRetiredRegexIsSameEverywhere: deploy.sh (standalone on the
// server), sql_frozen in the release kit, and the migrate executor carry
// the one retired v2.x regex literally the same, and it classifies the
// retired line's boundaries.
func TestSQLFrozenRetiredRegexIsSameEverywhere(t *testing.T) {
	root := v1Root(t)
	files := []string{".polyforge/deploy.sh", "tools/release/lib/aihub-build.sh", "internal/aihub/migrate.go"}
	var want string
	for _, rel := range files {
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("%s: %v", rel, err)
		}
		got := sqlFrozenVersionRegexes(string(raw))
		if len(got) != 1 {
			t.Fatalf("%s carries %d ^v2\\. version regexes, want exactly 1: %v", rel, len(got), got)
		}
		if want == "" {
			want = got[0]
		} else if got[0] != want {
			t.Fatalf("%s regex %q differs from %q", rel, got[0], want)
		}
	}
	re, err := regexp.Compile(want)
	if err != nil {
		t.Fatalf("retired regex %q does not compile: %v", want, err)
	}
	for _, c := range []struct {
		version string
		retired bool
	}{
		{"v0.3.1", false},
		{"v2.3.9", false},
		{"v2.4.0", true},
		{"v2.20.8", true},
		{"v2.21.0", false},
	} {
		if got := re.MatchString(c.version); got != c.retired {
			t.Errorf("%q retired = %v, want %v (regex %q)", c.version, got, c.retired, want)
		}
	}
}

// TestGateQDeclaresSQLFrozen: the local gate's Q group runs the
// sql_frozen wrapper with no escape hatch around it.
func TestGateQDeclaresSQLFrozen(t *testing.T) {
	raw := w68Raw(t, "tools/gate/groups.tsv")
	const row = "item\tQ\tsql-frozen\tcmd\thost\tbash tools/gate/lib/sql-frozen.sh"
	found := false
	for _, line := range strings.Split(raw, "\n") {
		if line == row {
			found = true
		}
	}
	if !found {
		t.Fatalf("groups.tsv lacks the Q sql-frozen row %q", row)
	}
	if _, err := os.Stat(filepath.Join(v1Root(t), "tools", "gate", "lib", "sql-frozen.sh")); err != nil {
		t.Fatalf("tools/gate/lib/sql-frozen.sh must exist: %v", err)
	}
}
