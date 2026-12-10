// carries: .polyforge/verify-scope.conf, workflows/_shared/scripts/verify-scope, tools/gate/groups.tsv

package test

// w528_mypy_gate_test.go: the workflow step scripts' type
// check — the local gate's Q.mypy item, mypy --strict — is one of this
// repository's verification commands, so a type error is red before a
// merge instead of on main afterwards.
//
//   - The develop lane's light verification of a change to a step script
//     (workflows/**/*.py) selects it.
//   - The full gate's plan carries it.
//
// The expected command is read from the gate's item itself
// (tools/gate/groups.tsv): the conf runs the very command the gate runs.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// w528MypyCommand is the gate's Q.mypy command, verbatim.
func w528MypyCommand(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(e2e344Root(t), "tools", "gate", "groups.tsv"))
	if err != nil {
		t.Fatalf("tools/gate/groups.tsv: %v", err)
	}
	for _, l := range strings.Split(string(raw), "\n") {
		if f := strings.Split(l, "\t"); len(f) == 6 && f[0] == "item" && f[1] == "Q" && f[2] == "mypy" {
			return f[5]
		}
	}
	t.Fatalf("tools/gate/groups.tsv has no Q.mypy item")
	return ""
}

// TestW528MypyGateLightTierSelectsIt: a light report on a change to a step
// script, under this repository's shipped conf, selects the gate's mypy command.
func TestW528MypyGateLightTierSelectsIt(t *testing.T) {
	want := w528MypyCommand(t)
	dir, base := w25e2eFixture(t, map[string]string{
		"go.mod":                         "module fixture.test/w528\n\ngo 1.21\n",
		"main.go":                        "package main\n\nfunc main() {}\n",
		".polyforge/verify-scope.conf":   w25engShippedConf(t),
		"workflows/_shared/scripts/x.py": "X = 1\n",
	})
	w25e2eWrite(t, dir, "workflows/_shared/scripts/x.py", "X = 2\n")
	w25e2eCommit(t, dir, "change a step script")

	r := w403Run(t, dir, "--light", "--base", base)
	if r.Light == nil || !*r.Light {
		t.Fatalf("--light must report light: true; got %v", r.Light)
	}
	if len(r.Paths) != 1 || r.Paths[0] != "workflows/_shared/scripts/x.py" {
		t.Fatalf("the change is the one step script; got paths %q", r.Paths)
	}
	for _, c := range r.Commands {
		if c.Cmd == want {
			return
		}
	}
	t.Fatalf("the light report of a step-script change does not select the gate's mypy command %q; commands: %+v", want, r.Commands)
}

// TestW528MypyGateFullTierPlanCarriesIt: the full gate's plan for this
// repository carries the gate's mypy command.
func TestW528MypyGateFullTierPlanCarriesIt(t *testing.T) {
	want := w528MypyCommand(t)
	r := w528FullTier(t, e2e344Root(t))
	for _, c := range r.Commands {
		if c.Cmd == want {
			return
		}
	}
	t.Fatalf("the full-tier plan does not carry the gate's mypy command %q; commands: %+v", want, r.Commands)
}

// w528FullTier is the engine's full-tier report for this repository at
// HEAD (an empty diff, --full).
func w528FullTier(t *testing.T, root string) (r struct {
	Commands []struct {
		Cmd string `json:"cmd"`
	} `json:"commands"`
}) {
	t.Helper()
	out, errb, code := w25e2eRun(t, root, nil, "--base", "HEAD", "--full", "--json")
	if code != 0 {
		t.Fatalf("workflows/_shared/scripts/verify-scope --base HEAD --full --json: exit %d\n%s", code, errb)
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatalf("--json stdout is not the report: %v\n%s", err, out)
	}
	return r
}
