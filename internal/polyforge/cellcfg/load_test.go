package cellcfg

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiscover(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"cli.toml", "cli-alpha.toml", "cli-default.toml", "cli-Bad.toml", "notes.txt"} {
		if err := os.WriteFile(filepath.Join(dir, f), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("Discover: %+v", got)
	}
	byName := map[string]CellFile{}
	for _, c := range got {
		byName[c.Profile] = c
	}
	if byName["alpha"].NameErr != nil || byName["default"].NameErr == nil || byName["Bad"].NameErr == nil {
		t.Fatalf("name validity: %+v", got)
	}
	if err := os.Mkdir(filepath.Join(dir, "instances"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Discover(dir); err == nil {
		t.Fatal("an instances/ directory must be refused by name")
	}
}

func TestMatchCwd(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	sub := filepath.Join(a, "deep", "er")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	idx := []IndexEntry{{Profile: "default", Workspace: b, Projects: []string{"d"}}, {Profile: "alpha", Workspace: a, Projects: []string{"x"}}}
	if p, ok, err := MatchCwd(idx, sub, ""); err != nil || !ok || p != "alpha" {
		t.Fatalf("descendant cwd: %q %v %v", p, ok, err)
	}
	if p, ok, err := MatchCwd(idx, b, "unrelated"); err != nil || !ok || p != "default" {
		t.Fatalf("exact cwd (one candidate wins whatever the hint): %q %v %v", p, ok, err)
	}
	if _, ok, err := MatchCwd(idx, t.TempDir(), ""); ok || err != nil {
		t.Fatalf("an unmapped cwd matched: %v %v", ok, err)
	}
}

// TestMatchCwdSharedDirectory (polyforge#291): a directory several Cells
// map resolves through the project hint — the Cell mapping it there,
// else the one candidate mapping it anywhere — and is otherwise the typed
// ambiguity naming every candidate and its projects, never default.
func TestMatchCwdSharedDirectory(t *testing.T) {
	shared, elsewhere := t.TempDir(), t.TempDir()
	idx := []IndexEntry{
		{Profile: "beta", Workspace: shared, Projects: []string{"b1"}},
		{Profile: "alpha", Workspace: shared, Projects: []string{"a1", "a2"}},
		{Profile: "alpha", Workspace: elsewhere, Projects: []string{"a3"}},
		{Profile: "default", Workspace: t.TempDir(), Projects: []string{"b1x"}},
	}
	for hint, want := range map[string]string{"a2": "alpha", "b1": "beta", "a3": "alpha"} {
		if p, ok, err := MatchCwd(idx, shared, hint); err != nil || !ok || p != want {
			t.Fatalf("hint %s: %q %v %v, want %s", hint, p, ok, err, want)
		}
	}
	for _, hint := range []string{"", "ghost", "b1x"} {
		p, ok, err := MatchCwd(idx, shared, hint)
		var ae *AmbiguousCwdError
		if ok || p != "" || !errors.As(err, &ae) {
			t.Fatalf("hint %q must be ambiguous: %q %v %v", hint, p, ok, err)
		}
		if len(ae.Candidates) != 2 || ae.Candidates[0].Profile != "alpha" || ae.Candidates[1].Profile != "beta" {
			t.Fatalf("candidates must be every matching Cell, sorted: %+v", ae.Candidates)
		}
		msg := err.Error()
		for _, want := range []string{"Cell alpha maps project(s) a1, a2", "Cell beta maps project(s) b1", "--project", "<project>#<seq>", "--profile", "nothing was sent"} {
			if !strings.Contains(msg, want) {
				t.Fatalf("ambiguity message lacks %q: %s", want, msg)
			}
		}
	}
}
