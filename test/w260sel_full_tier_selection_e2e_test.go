// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"reflect"
	"strings"
	"testing"
)

const w260SelConf = `stack=npm
fast_gate=echo FAST
e2e_runner=npm run test:e2e:all --
full_command=npm run test:e2e:all
smoke_suite=e2e/smoke-core.mjs
smoke_suite=e2e/smoke-jobs.mjs
`

// w260SelNpmFiles is an npm tree whose four suites declare their covered
// paths, one helper is imported by one suite, the runner target is excluded,
// and the smoke suites carry nothing.
func w260SelNpmFiles() map[string]string {
	return map[string]string{
		"package.json": "" +
			"{\n  \"name\": \"w260-sel\",\n  \"scripts\": {\"lint\": \"eslint .\", \"test:e2e:all\": \"node e2e/all.mjs\"}\n}\n",
		"components/Panel.tsx":         "export const Panel = 1;\n",
		"components/Other.tsx":         "export const Other = 1;\n",
		"internal/secret.ts":           "export const secret = 1;\n",
		"scripts/deploy.sh":            "#!/bin/sh\necho deploy\n",
		"docs/guide.md":                "# guide\n",
		"e2e/timeouts.mjs":             "export const t = 1;\n",
		"e2e/panel.mjs":                "// carries: components/Panel*\nconsole.log('panel');\n",
		"e2e/other.mjs":                "// carries: components/Other*\nconsole.log('other');\n",
		"e2e/panel-import.mjs":         "// carries: never/*\nimport { t } from './timeouts.mjs';\nconsole.log(t);\n",
		"e2e/smoke-core.mjs":           "// carries: never/*\nconsole.log('smoke core');\n",
		"e2e/smoke-jobs.mjs":           "// carries: never/*\nconsole.log('smoke jobs');\n",
		"e2e/all.mjs":                  "// carries: components/*\nconsole.log('all');\n",
		".polyforge/verify-scope.conf": w260SelConf,
	}
}

func checkSelection(t *testing.T, dir, base, fast string, want []string, uncovered ...string) {
	t.Helper()
	r := projectPlan(t, dir, base, "full")
	if !reflect.DeepEqual(r.phase("fast"), []string{fast}) || !reflect.DeepEqual(r.phase("full"), want) {
		t.Fatalf("want fast %q then %v: %+v", fast, want, r)
	}
	key := "fixture"
	if strings.HasSuffix(dir, "/pi-web") {
		key += "/pi-web"
	}
	if got := r.Uncovered[key]; strings.Join(got, "\n") != strings.Join(uncovered, "\n") {
		t.Errorf("uncovered: %v, want %v", got, uncovered)
	}
}
func TestFullTierSelection(t *testing.T) {
	const smoke = "e2e/smoke-core.mjs e2e/smoke-jobs.mjs"
	const runner = "npm run test:e2e:all"
	for _, tc := range []struct{ path, selected, missing string }{
		{"components/Panel.tsx", "e2e/panel.mjs " + smoke, ""}, {"e2e/timeouts.mjs", "e2e/panel-import.mjs " + smoke, ""}, {"docs/guide.md", smoke, ""}, {"scripts/deploy.sh", smoke, "scripts/deploy.sh"}, {"internal/secret.ts", "", "internal/secret.ts"}, {".polyforge/verify-scope.conf", "", ".polyforge/verify-scope.conf"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			files := w260SelNpmFiles()
			files[".polyforge/verify-scope.conf"] += "forced_full=internal/*\n"
			dir, base := w25e2eFixture(t, files)
			w25e2eWrite(t, dir, tc.path, files[tc.path]+"\n")
			w25e2eCommit(t, dir, "change")
			want := runner
			if tc.selected != "" {
				want += " -- " + tc.selected
			}
			checkSelection(t, dir, base, "echo FAST", []string{want}, tc.missing)
		})
	}
}
