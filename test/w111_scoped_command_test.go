// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts

package test

// w111_scoped_command_test.go (polyforge#111 u2): the conf key
// `scoped_command=<glob>|<command>` — the owner-confirmed conditional
// command mapping (2026-11-17T20:55:26Z). A changed path an exclude= match
// has not removed that matches the glob adds the declared command to the
// scoped selection, once per declaration, in file order, after the
// analyzer's own commands, reported as a scoped command of source conf;
// the light tier included, --full and --micro never; a value without its
// `|`, an empty glob or an empty command is diagnosed and fails the conf
// closed.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestW111ScopedCommand$' -count=1 -v

import (
	"strings"
	"testing"
)

// w111scCommand is one reported command; the source reaches the JSON too.
type w111scCommand struct {
	Name   string `json:"name"`
	Phase  string `json:"phase"`
	Source string `json:"source"`
	Cmd    string `json:"cmd"`
}

// w111scReport is the subset of the --json report this file judges.
type w111scReport struct {
	Mode        string          `json:"mode"`
	Paths       []string        `json:"paths"`
	Commands    []w111scCommand `json:"commands"`
	Diagnostics []string        `json:"diagnostics"`
}

func (r w111scReport) scoped() []w111scCommand {
	var out []w111scCommand
	for _, c := range r.Commands {
		if c.Phase == "scoped" {
			out = append(out, c)
		}
	}
	return out
}

func w111scFiles(conf string) map[string]string {
	return map[string]string{
		"go.mod":                       "module fixture.test/w111sc\n\ngo 1.21\n",
		"lib/lib.go":                   "package lib\n\nfunc Value() int { return 1 }\n",
		"docs/guide.md":                "# guide\n",
		"other/thing.txt":              "x\n",
		".polyforge/verify-scope.conf": conf,
	}
}

const w111scConf = `stack=go
fast_gate=echo FAST
scoped_command=lib/*|python3 -m pytest tests/
scoped_command=docs/*|echo DOCS-CHANGED
`

func TestScopedCommandSelected(t *testing.T) {
	for _, tier := range []string{"", "light"} {
		dir, base := w25e2eFixture(t, w111scFiles(w111scConf))
		w25e2eWrite(t, dir, "lib/lib.go", "package lib\n\nfunc Value() int { return 2 }\n")
		w25e2eCommit(t, dir, "change lib")
		r := projectPlan(t, dir, base, tier)
		if r.full() {
			t.Fatalf("a lib change must stay scoped (tier=%v), full=%v (diagnostics %v)", tier, r.full(), r.Diagnostics)
		}
		got := r.phase("scoped")
		if len(got) != 2 || !strings.Contains(got[0], "./lib") {
			t.Fatalf("the analyzer's package command comes first: %+v", got)
		}
		if got[1] != "python3 -m pytest tests/" {
			t.Fatalf("the matched scoped_command follows, source conf: %+v", got)
		}

		// polyforge#85 fix build (verification r2#1): each fixture owns its
		// --base. polyforge#238 u1: the fixture helper gives every fixture base
		// its own commit second, so the docs fixture's base is a different SHA
		// without a wall-clock wait — the scenario still proves the engine
		// reads THIS fixture's --base, never a stale one from the previous
		// fixture (which would fall back to the full tier and leave scoped()
		// empty).
		dir, base = w25e2eFixture(t, w111scFiles(w111scConf))
		w25e2eWrite(t, dir, "docs/guide.md", "# guide 2\n")
		w25e2eCommit(t, dir, "change docs")
		r = projectPlan(t, dir, base, tier)
		if got := r.phase("scoped"); len(got) != 1 || got[0] != "echo DOCS-CHANGED" {
			t.Fatalf("a docs change matches only the docs declaration: %+v", got)
		}

		dir, base = w25e2eFixture(t, w111scFiles(w111scConf))
		w25e2eWrite(t, dir, "other/thing.txt", "y\n")
		w25e2eCommit(t, dir, "change other")
		r = projectPlan(t, dir, base, tier)
		if got := r.phase("scoped"); len(got) != 0 {
			t.Fatalf("a path no declaration matches adds nothing: %+v", got)
		}
	}
}

// TestScopedCommandExcludedAndOnce: an exclude= match removes the path
// from the mapping's reach — a change confined to the excluded path adds
// nothing (delete the engine's path_excluded check and this reds) — and one
// declaration adds its command however many of its paths changed.
func TestScopedCommandExcludedAndOnce(t *testing.T) {
	conf := "stack=go\nfast_gate=echo FAST\nexclude=lib/skip.go\nscoped_command=lib/*|echo LIB-SUITE\n"
	dir, base := w25e2eFixture(t, w111scFiles(conf))
	w25e2eWrite(t, dir, "lib/skip.go", "package lib\n\nfunc Skipped() int { return 1 }\n")
	w25e2eCommit(t, dir, "change the excluded path alone")
	r := projectPlan(t, dir, base, "light")
	got := r.phase("scoped")
	for _, c := range got {
		if c == "echo LIB-SUITE" {
			t.Fatalf("a changed path an exclude= match removed must not trigger the declaration:\n%+v", got)
		}
	}

	dir, base = w25e2eFixture(t, w111scFiles(conf))
	w25e2eWrite(t, dir, "lib/skip.go", "package lib\n\nfunc Skipped() int { return 1 }\n")
	w25e2eWrite(t, dir, "lib/two.go", "package lib\n\nfunc Two() int { return 2 }\n")
	w25e2eCommit(t, dir, "change lib twice")
	r = projectPlan(t, dir, base, "light")
	got = r.phase("scoped")
	count := 0
	for _, c := range got {
		if c == "echo LIB-SUITE" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("one declaration adds its command once however many paths match: %+v", got)
	}
	if len(got) != 2 || !strings.Contains(got[0], "./lib") {
		t.Fatalf("the excluded path still counts for the analyzer's own package selection, the mapping adds once: %+v", got)
	}
}

// TestScopedCommandMalformedFailsClosed: a declaration without its |,
// with an empty glob or an empty command is diagnosed and fails the conf
// closed.
func TestScopedCommandMalformedFailsClosed(t *testing.T) {
	for name, line := range map[string]string{
		"no separator":  "scoped_command=echo NO-PIPE",
		"empty glob":    "scoped_command=|echo EMPTY-GLOB",
		"empty command": "scoped_command=lib/*|",
	} {
		t.Run(name, func(t *testing.T) {
			conf := "stack=go\nfast_gate=echo FAST\n" + line + "\n"
			dir, base := w25e2eFixture(t, w111scFiles(conf))
			w25e2eWrite(t, dir, "lib/lib.go", "package lib\n\nfunc Value() int { return 2 }\n")
			w25e2eCommit(t, dir, "change lib")
			r := projectPlan(t, dir, base, "light")
			if !r.full() {
				t.Fatalf("a malformed scoped_command must fail closed, got %q (diagnostics %v)", r.phase(""), r.Diagnostics)
			}
			if !r.diag("invalid declaration: scoped_command") {
				t.Fatalf("the diagnostic must name the rejected scoped_command line: %v", r.Diagnostics)
			}
		})
	}
}

func TestScopedCommandExcludedFromFullAndFast(t *testing.T) {
	files := w111scFiles(w111scConf)
	files[".polyforge/verify-scope.conf"] = "stack=go\nfast_gate=echo FAST\nmicro_path=docs/*\nmicro_check=echo MICRO\nscoped_command=docs/*|echo DOCS-CHANGED\n"
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "docs/guide.md", "# guide 2\n")
	w25e2eCommit(t, dir, "change docs")

	f := projectPlan(t, dir, base, "full")
	if !f.full() {
		t.Fatalf("want full plan, got %+v", f.Commands)
	}
	for _, c := range f.Commands {
		if strings.Contains(c.script(), "DOCS-CHANGED") {
			t.Fatalf("a full-tier report never carries a scoped_command: %+v", f.Commands)
		}
	}
	m := projectPlan(t, dir, base, "fast")
	if len(m.phase("fast")) != 1 || len(m.Commands) != 1 {
		t.Fatalf("fast must only run the fast gate: %+v", m.Commands)
	}
	for _, c := range m.Commands {
		if strings.Contains(c.script(), "DOCS-CHANGED") {
			t.Fatalf("a fast plan never carries a scoped_command: %+v", m.Commands)
		}
	}
}

// TestScopedCommandNestedRoot: a nested engine root reads its own
// conf's declarations, its paths relative to itself.
func TestScopedCommandNestedRoot(t *testing.T) {
	files := map[string]string{
		"go.mod":                           "module fixture.test/w111sc\n\ngo 1.21\n",
		"cmd/app/main.go":                  "package main\n\nfunc main() {}\n",
		"sub/go.mod":                       "module fixture.test/w111sc/sub\n\ngo 1.21\n",
		"sub/lib/lib.go":                   "package lib\n\nfunc Value() int { return 1 }\n",
		"sub/.polyforge/verify-scope.conf": "stack=go\nfast_gate=echo FAST\nscoped_command=lib/*|python3 -m pytest tests/\n",
	}
	dir, base := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "sub/lib/lib.go", "package lib\n\nfunc Value() int { return 2 }\n")
	w25e2eCommit(t, dir, "change sub/lib")
	r := projectPlan(t, dir+"/sub", base, "light")
	got := r.phase("scoped")
	if len(got) != 2 || !strings.Contains(got[0], "./lib") || got[1] != "python3 -m pytest tests/" {
		t.Fatalf("the nested root reads its own scoped_command lines, paths relative to itself: %+v", got)
	}
}
