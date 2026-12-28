// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"fmt"
	"strings"
	"testing"
)

// w50PrefixFiles is a repository of suites that all carry lib/app.js, with the
// threshold at 2 and an optional light-tier prefix declaration.
func w50PrefixFiles(suites int, prefix string) map[string]string {
	files := map[string]string{
		"package.json":                 `{"scripts":{"test:e2e":"node e2e/all.mjs"}}` + "\n",
		".polyforge/verify-scope.conf": "stack=npm\ne2e_runner=npm run test:e2e --\ne2e_start_threshold=2\n",
		"lib/app.js":                   "export const app = 1;\n",
	}
	if prefix != "" {
		files[".polyforge/verify-scope.conf"] += "e2e_start_prefix=" + prefix + "\n"
	}
	for i := 0; i < suites; i++ {
		files[fmt.Sprintf("e2e/suite-%02d.mjs", i)] = "// carries: lib/app.js\nconsole.log('suite');\n"
	}
	return files
}

// TestEndToEndStartPrefixKey pins the light-tier prefix as a declared key
// (AC5): the value the engine puts before the e2e_runner=
// command when the selection exceeds e2e_start_threshold is the conf's
// e2e_start_prefix= declaration — a repository declaring no key gets no
// prefix — so no engine text names a repository's own environment
// variable.
func TestEndToEndStartPrefixKey(t *testing.T) {
	for _, tc := range []struct {
		name   string
		suites int
		prefix string
		want   string
	}{
		{name: "custom declared prefix is used verbatim", suites: 3, prefix: "W50_MODE=start", want: "W50_MODE=start "},
		{name: "no declared prefix, no prefix", suites: 3, prefix: "", want: ""},
		{name: "below threshold the prefix is not added", suites: 1, prefix: "W50_MODE=start", want: ""},
		{name: "at threshold the prefix is not added", suites: 2, prefix: "W50_MODE=start", want: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir, base := w25e2eFixture(t, w50PrefixFiles(tc.suites, tc.prefix))
			w25e2eWrite(t, dir, "lib/app.js", "export const app = 2;\n")
			w25e2eCommit(t, dir, "change app")
			r := projectPlan(t, dir, base, "light")
			var selected []string
			for _, c := range r.Commands {
				if c.Phase == "scoped" && strings.Contains(c.script(), "npm run test:e2e") {
					selected = append(selected, c.script())
				}
			}
			if len(selected) != 1 {
				t.Fatalf("expected one selected e2e command, got %q", selected)
			}
			if got := selected[0]; !strings.HasPrefix(got, tc.want+"npm run test:e2e") {
				t.Fatalf("selected %d suites: want the command to start %q, got %q", tc.suites, tc.want+"npm run test:e2e", got)
			}
		})
	}
}
