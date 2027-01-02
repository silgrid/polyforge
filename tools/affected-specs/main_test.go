// carries: tools/affected-specs/*

package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/testenv"
)

func TestMain(m *testing.M) { testenv.Main(m) }

func write(t *testing.T, dir, rel, body string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func cli(t *testing.T, args ...string) (int, string) {
	t.Helper()
	var out bytes.Buffer
	rc := run(args, &out, &out)
	return rc, out.String()
}

func world(t *testing.T) string {
	dir := t.TempDir()
	write(t, dir, "package.json", `{"workspaces": ["apps/desktop", "packages/*"]}`)
	write(t, dir, "packages/contract/package.json", `{"name": "@polyforge/contract", "exports": {".": "./src/index.ts"}}`)
	write(t, dir, "packages/contract/src/index.ts", "export const x = 1;\n")
	write(t, dir, "packages/core/package.json", `{"name": "@polyforge/core", "exports": {"./*": {"source": "./src/*/index.ts", "default": "./dist/*.mjs"}}}`)
	write(t, dir, "packages/core/src/wire/index.ts", "export const w = 1;\n")
	write(t, dir, "apps/desktop/playwright.config.ts", "export default {};\n")
	write(t, dir, "apps/desktop/src/renderer/JobsPane.tsx", "export function JobsPane() {}\n")
	write(t, dir, "apps/desktop/src/renderer/SessionView.tsx", "import { JobsPane } from './JobsPane';\nexport function SessionView() {}\n")
	write(t, dir, "apps/desktop/src/renderer/format.ts", "export const f = 1;\n")
	write(t, dir, "apps/desktop/src/renderer/main.tsx", "import './SessionView.tsx';\nimport './format.ts';\n")
	write(t, dir, "apps/desktop/src/renderer/index.html", `<script type="module" src="./main.tsx"></script>`)
	write(t, dir, "apps/desktop/test/a-fixture.ts", "import { SessionView } from '../src/renderer/SessionView.tsx';\nimport { w } from '@polyforge/core/wire';\n")
	write(t, dir, "apps/desktop/test/a.spec.ts", "import { test } from '@playwright/test';\nimport { s } from './a-fixture.ts';\n")
	write(t, dir, "apps/desktop/test/b-fixture.html", `<script type="module" src="./b-fixture.tsx"></script>`)
	write(t, dir, "apps/desktop/test/b-fixture.tsx", "import { x } from '@polyforge/contract';\n")
	write(t, dir, "apps/desktop/test/b.spec.ts", "const url = `${origin}/test/b-fixture.html`;\n")
	write(t, dir, "apps/desktop/test/c.spec.ts", "// carries: apps/desktop/src/renderer/format.ts, apps/desktop/src/renderer/dash/*\n\nimport { test } from '@playwright/test';\n// carries: apps/desktop/src/renderer/other.ts\n")
	write(t, dir, "apps/desktop/test/d.spec.ts", "// the JobsPane's rows, via the app's own index.html\nawait page.goto('/');\n")
	write(t, dir, "apps/desktop/test/sub/e.spec.ts", "await page.goto('/');\n")
	git(t, dir, "init", "-q", "-b", "main")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", "one")
	return dir
}

func specs(out string) string { return strings.Join(strings.Fields(out), " ") }

// carries: glob selects; the app's own entry does not drag every spec in.
func TestSelectsBySpecImportCarriesAndName(t *testing.T) {
	dir := world(t)
	p := "apps/desktop/test/"
	cases := []struct {
		paths []string
		want  string
	}{
		{[]string{"apps/desktop/src/renderer/JobsPane.tsx"}, p + "a.spec.ts " + p + "d.spec.ts"},
		{[]string{"apps/desktop/src/renderer/SessionView.tsx"}, p + "a.spec.ts"},
		{[]string{"packages/contract/src/index.ts"}, p + "b.spec.ts"},
		{[]string{"packages/core/src/wire/index.ts"}, p + "a.spec.ts"},
		{[]string{"apps/desktop/src/renderer/format.ts"}, p + "c.spec.ts"},
		{[]string{"apps/desktop/src/renderer/dash/Panel.tsx"}, p + "c.spec.ts"},
		{[]string{"apps/desktop/test/sub/e.spec.ts"}, p + "sub/e.spec.ts"},
		{[]string{"apps/desktop/test/b-fixture.tsx"}, p + "b.spec.ts"},
		{[]string{"docs/x.md", "apps/desktop/src/renderer/main.tsx"}, ""},
		{[]string{"apps/desktop/src/renderer/other.ts"}, ""},
		{[]string{"apps/desktop/playwright.config.ts"}, p + "a.spec.ts " + p + "b.spec.ts " + p + "c.spec.ts " + p + "d.spec.ts " + p + "sub/e.spec.ts"},
	}
	for _, c := range cases {
		rc, out := cli(t, append([]string{"-C", dir}, c.paths...)...)
		if rc != 0 || specs(out) != c.want {
			t.Errorf("%v: rc %d, got %q, want %q", c.paths, rc, specs(out), c.want)
		}
	}
	if rc, out := cli(t, "-C", dir, "-why", "apps/desktop/src/renderer/JobsPane.tsx"); rc != 0 || !strings.Contains(out, "d.spec.ts\tnames apps/desktop/src/renderer/JobsPane.tsx") {
		t.Errorf("-why: rc %d\n%s", rc, out)
	}
}

func TestBaseDiffAndRunWithNothingSelected(t *testing.T) {
	dir := world(t)
	write(t, dir, "packages/contract/src/index.ts", "export const x = 2;\n")
	git(t, dir, "commit", "-q", "-am", "two")
	if rc, _ := cli(t, "-C", dir); rc != 1 {
		t.Fatal("a missing default base must fail")
	}
	git(t, dir, "update-ref", "refs/remotes/origin/trunk", "HEAD~1")
	git(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
	if rc, out := cli(t, "-C", dir); rc != 0 || specs(out) != "apps/desktop/test/b.spec.ts" {
		t.Fatalf("default base: rc %d %q", rc, out)
	}
	if rc, out := cli(t, "-C", dir, "-base", "HEAD~1"); rc != 0 || specs(out) != "apps/desktop/test/b.spec.ts" {
		t.Fatalf("-base: rc %d %q", rc, out)
	}
	if rc, out := cli(t, "-C", dir, "-run", "docs/x.md"); rc != 0 || !strings.Contains(out, "nothing to run") {
		t.Fatalf("-run with none: rc %d %q", rc, out)
	}
	if rc, _ := cli(t, "-C", dir, "-base", "HEAD~1", "docs/x.md"); rc != 2 {
		t.Fatal("-base beside paths must be a usage error")
	}
	if rc, _ := cli(t, "-C", dir, "-base", "no-such-rev"); rc != 1 {
		t.Fatal("an unreadable diff must fail, never answer nothing")
	}
}

func TestRealRepositoryRendererComponent(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	sel, err := Select(root, []string{"apps/desktop/src/renderer/SubagentWorktree.tsx"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := sel["apps/desktop/test/subagent-worktree.spec.ts"]; !ok {
		t.Fatalf("SubagentWorktree.tsx must select subagent-worktree.spec.ts, got %v", sel)
	}
	sel, err = Select(root, []string{"packages/session/src/live-reply.ts"})
	if err != nil {
		t.Fatal(err)
	}
	if len(sel) == 0 {
		t.Fatal("a service file the fixture server imports must select its specs")
	}
	sel, err = Select(root, []string{"internal/docfrag/docfrag.go"})
	if err != nil || len(sel) != 0 {
		t.Fatalf("a Go file reaches no spec, got %v (%v)", sel, err)
	}
}

const fakePlaywright = `
import { appendFileSync } from 'node:fs';
const at = process.argv.find((arg) => arg.includes('.spec.ts:'));
const times = process.argv.find((arg) => arg.startsWith('--repeat-each=')).split('=')[1];
appendFileSync(process.env.RERUNS, process.env.CLIENT_FIXTURE_PORT + ' ' + process.argv.slice(3).join(' ') + '\n');
const red = at === process.env.RED_ALONE;
console.log(red ? '  1 failed' : '  ' + (process.env.PASSED ?? times) + ' passed (3.0s)');
process.exitCode = red ? 1 : 0;
`

func redWorld(t *testing.T, summary string) (dir, reruns string) {
	t.Helper()
	dir = world(t)
	for _, rel := range []string{"tools/affected-specs/rerun.mjs", "tools/gate/lib/rerun.mjs"} {
		body, err := os.ReadFile(filepath.Join("../..", rel))
		if err != nil {
			t.Fatal(err)
		}
		write(t, dir, rel, string(body))
	}
	write(t, dir, "node_modules/@playwright/test/package.json", `{"type": "module"}`)
	write(t, dir, "node_modules/@playwright/test/cli.js", fakePlaywright)
	write(t, dir, "summary", summary)
	write(t, dir, "bin/npx", "#!/bin/sh\ncat ../../summary\nexit 1\n")
	if err := os.Chmod(filepath.Join(dir, "bin/npx"), 0o755); err != nil {
		t.Fatal(err)
	}
	reruns = filepath.Join(dir, "reruns")
	t.Setenv("PATH", filepath.Join(dir, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("RERUNS", reruns)
	return dir, reruns
}

func redLine(n int) string {
	return fmt.Sprintf("    [desktop-ui-kit] › test/a.spec.ts:%d:1 › red %d ────\n", n, n)
}

func TestRedSpecsRunAgainAlone(t *testing.T) {
	dir, reruns := redWorld(t, "  2 failed\n"+redLine(3)+redLine(7)+"  9 passed (3.0m)\n")
	rc, out := cli(t, "-C", dir, "-run", "apps/desktop/test/a.spec.ts")
	if rc != 0 {
		t.Fatalf("green alone: rc %d\n%s", rc, out)
	}
	for _, name := range []string{"red 3", "red 7"} {
		if !strings.Contains(out, "偶发 [desktop-ui-kit] › test/a.spec.ts › "+name) {
			t.Errorf("the output does not name %s\n%s", name, out)
		}
	}
	calls, err := os.ReadFile(reruns)
	if err != nil {
		t.Fatal(err)
	}
	want := "31466 --project=desktop-ui-kit test/a.spec.ts:3:1 --repeat-each=20 "
	if !strings.HasPrefix(string(calls), want) || strings.Count(string(calls), "\n") != 2 {
		t.Errorf("reruns %q, want two, the first %q", calls, want)
	}
	if strings.Contains(string(calls), "test-results") || !strings.Contains(string(calls), "--output=.cache/rerun-results") {
		t.Errorf("the rerun must leave the first run's evidence alone: %q", calls)
	}

	t.Setenv("RED_ALONE", "test/a.spec.ts:7:1")
	if rc, out := cli(t, "-C", dir, "-run", "apps/desktop/test/a.spec.ts"); rc != 1 || !strings.Contains(out, "red 7: red again alone") {
		t.Fatalf("red alone: rc %d\n%s", rc, out)
	}
}

func TestRedSpecOwesEveryRun(t *testing.T) {
	other := strings.Replace(redLine(3), "red 3", "red 4", 1)
	cases := []struct {
		name, summary, passed string
		want                  int
	}{
		{"one run short", "  1 failed\n" + redLine(3), "19", 1},
		{"two tests on one line, run as one", "  2 failed\n" + redLine(3) + other, "20", 1},
		{"two tests on one line", "  2 failed\n" + redLine(3) + other, "40", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir, _ := redWorld(t, c.summary)
			t.Setenv("PASSED", c.passed)
			if rc, out := cli(t, "-C", dir, "-run", "apps/desktop/test/a.spec.ts"); rc != c.want {
				t.Errorf("rc %d, want %d\n%s", rc, c.want, out)
			}
		})
	}
}

func TestRedRunThatCannotBeExcused(t *testing.T) {
	six := ""
	for n := 1; n <= 6; n++ {
		six += redLine(n)
	}
	cases := map[string]string{
		"more than five": "  6 failed\n" + six + "  9 passed (3.0m)\n",
		"never ran":      "  1 failed\n" + redLine(3) + "  2 did not run\n  9 passed (3.0m)\n",
		"not all named":  "  2 failed\n" + redLine(3) + "  9 passed (3.0m)\n",
		"no summary":     "Error: http://127.0.0.1:31866 is already used\n",
	}
	for name, summary := range cases {
		t.Run(name, func(t *testing.T) {
			dir, reruns := redWorld(t, summary)
			if rc, out := cli(t, "-C", dir, "-run", "apps/desktop/test/a.spec.ts"); rc != 1 {
				t.Errorf("rc %d\n%s", rc, out)
			}
			if _, err := os.Stat(reruns); !os.IsNotExist(err) {
				t.Errorf("no test may run again: %v", err)
			}
		})
	}
}
