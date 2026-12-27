// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf, .polyforge/capabilities.json

package test

import (
	"path/filepath"
	"strings"
	"testing"
)

const w366NestedConf = `stack=npm
fast_gate=echo NESTED-FAST
forced_full=.polyforge
forced_full=.polyforge/*
forced_full=next.config.ts
e2e_runner=npm run test:e2e:all --
full_command=npm run test:e2e:all
smoke_suite=e2e/smoke.mjs
`

// w366Files is a work tree whose top is a Go module driven by this
// repository's shipped root conf, with an npm package under pi-web/ that
// carries its own conf: two suites declare one lib file each, the runner
// target is never a suite, and the smoke suite declares nothing it covers.
func w366Files(t *testing.T) map[string]string {
	t.Helper()
	return map[string]string{
		"go.mod":                              "module fixture.test/w366\n\ngo 1.21\n",
		"cmd/app/main.go":                     "package main\n\nfunc main() {}\n",
		"tools/audit-deps":                    "",
		".polyforge/verify-scope.conf":        w25engShippedConf(t),
		".polyforge/capabilities.json":        w25engShippedCapabilities(t),
		"pi-web/go.mod":                       "module fixture.test/w366/pi-web\n\ngo 1.21\n",
		"pi-web/package.json":                 "{\n  \"name\": \"w366-nested\",\n  \"scripts\": {\"lint\": \"eslint .\", \"test:e2e:all\": \"node e2e/all.mjs\"}\n}\n",
		"pi-web/.polyforge/verify-scope.conf": w366NestedConf,
		"pi-web/next.config.ts":               "export default {};\n",
		"pi-web/lib/panel.ts":                 "export const panel = 1;\n",
		"pi-web/lib/other.ts":                 "export const other = 1;\n",
		"pi-web/proxy.ts":                     "export const proxy = 1;\n",
		"pi-web/docs/guide.md":                "# guide\n",
		"pi-web/e2e/all.mjs":                  "// carries: lib/*\nconsole.log('all');\n",
		"pi-web/e2e/panel.mjs":                "// carries: lib/panel*\nconsole.log('panel');\n",
		"pi-web/e2e/other.mjs":                "// carries: lib/other*\nconsole.log('other');\n",
		"pi-web/e2e/smoke.mjs":                "// carries: never/*\nconsole.log('smoke');\n",
	}
}

// w366Report is the subset of the --json report these scenarios judge.
func TestNestedRootUsesItsOwnChecksAndRelativePaths(t *testing.T) {
	for _, tc := range []struct{ path, scoped, full, missing string }{
		{"lib/panel.ts", "e2e/panel.mjs", " -- e2e/panel.mjs e2e/smoke.mjs", ""}, {"docs/guide.md", "", " -- e2e/smoke.mjs", ""}, {"proxy.ts", "", " -- e2e/smoke.mjs", "proxy.ts"}, {"next.config.ts", "", "", "next.config.ts"}, {".polyforge/verify-scope.conf", "", "", ".polyforge/verify-scope.conf"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			files := w366Files(t)
			dir, base := w25e2eFixture(t, files)
			nested := filepath.Join(dir, "pi-web")
			w25e2eWrite(t, nested, tc.path, files["pi-web/"+tc.path]+"\n")
			w25e2eWrite(t, dir, "cmd/app/main.go", "package main\nfunc main(){println()}\n")
			w25e2eCommit(t, dir, "change both roots")
			light := projectPlan(t, nested, base, "light")
			want := ""
			if tc.scoped != "" {
				want = "npm run test:e2e:all -- " + tc.scoped
			}
			if light.full() || strings.Join(light.phase("scoped"), "\n") != want || strings.Join(light.phase("fast"), "\n") != "echo NESTED-FAST" {
				t.Fatalf("nested: %+v", light)
			}
			checkSelection(t, nested, base, "echo NESTED-FAST", []string{"npm run test:e2e:all" + tc.full, "sh ../tools/audit-deps --go --ledger '../.polyforge/audit-exemptions.conf'"}, tc.missing)
			top := projectPlan(t, dir, base, "light")
			if !strings.Contains(strings.Join(top.phase("scoped"), "\n"), "./cmd/app") || strings.Contains(strings.Join(top.phase(""), "\n"), "NESTED-FAST") {
				t.Fatalf("top: %+v", top)
			}
		})
	}
}
