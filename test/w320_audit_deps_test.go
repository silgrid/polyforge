package test

// No network: stub npm and govulncheck (test/testdata/audit/bin/) come first on PATH and replay recorded output.
// w320_audit_e2e_test.go reads the real advisory sources.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func w320aRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func w320aFixture(t *testing.T, name string) string {
	t.Helper()
	return filepath.Join(w320aRoot(t), "test", "testdata", "audit", name)
}

type w320aRun struct {
	npmOut, npmErr, npmRC          string
	npmProdOut                     string // the production-tree audit's replayed report (--omit=dev)
	govulnOut, govulnErr, govulnRC string
	path                           string // PATH override; empty = stubs first, then the host PATH
	args                           []string
}

func w320aExec(t *testing.T, dir string, r w320aRun) (string, int, string) {
	t.Helper()
	argLog := filepath.Join(t.TempDir(), "args")
	path := r.path
	if path == "" {
		path = w320aFixture(t, "bin") + string(os.PathListSeparator) + os.Getenv("PATH")
	}
	env := []string{"PATH=" + path, "W320_STUB_ARGS=" + argLog}
	add := func(k, v string) {
		if v != "" {
			env = append(env, k+"="+v)
		}
	}
	add("W320_NPM_OUT", r.npmOut)
	add("W320_NPM_PROD_OUT", r.npmProdOut)
	add("W320_NPM_ERR", r.npmErr)
	add("W320_NPM_RC", r.npmRC)
	add("W320_GOVULN_OUT", r.govulnOut)
	add("W320_GOVULN_ERR", r.govulnErr)
	add("W320_GOVULN_RC", r.govulnRC)
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if k == "PATH" || strings.HasPrefix(k, "W320_") || k == "NODE_ENV" {
			continue
		}
		env = append(env, kv)
	}
	cmd := exec.Command("/bin/sh", append([]string{filepath.Join(w320aRoot(t), "tools", "audit-deps")}, r.args...)...)
	cmd.Dir = dir
	cmd.Env = env
	var errb strings.Builder
	cmd.Stderr = &errb
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("run tools/audit-deps: %v", err)
		}
		code = ee.ExitCode()
	}
	args, _ := os.ReadFile(argLog)
	return errb.String(), code, string(args)
}

func w320aTree(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func w320aLedger(t *testing.T, rows ...string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "audit-exemptions.conf")
	if err := os.WriteFile(p, []byte("# ledger\n\n"+strings.Join(rows, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func w320aDay(days int) string {
	return time.Now().UTC().AddDate(0, 0, days).Format("2006-01-02")
}

func w320aRow(adv, pkg, from, expires string) string {
	return fmt.Sprintf("exempt=%s|%s|fixture reason|owner ruling 2026-11-04 fixture|%s|%s", adv, pkg, from, expires)
}

func w320aWant(t *testing.T, label, errb string, code, wantCode int, has []string, hasNot []string) {
	t.Helper()
	if code != wantCode {
		t.Fatalf("%s: exit %d, want %d; stderr:\n%s", label, code, wantCode, errb)
	}
	for _, s := range has {
		if !strings.Contains(errb, s) {
			t.Fatalf("%s: stderr lacks %q:\n%s", label, s, errb)
		}
	}
	for _, s := range hasNot {
		if strings.Contains(errb, s) {
			t.Fatalf("%s: stderr carries %q:\n%s", label, s, errb)
		}
	}
}

func TestAuditNpmThreshold(t *testing.T) {
	dir := w320aTree(t)
	errb, code, args := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web"}})
	w320aWant(t, "high", errb, code, 1,
		[]string{"finding: surface npm:web: GHSA-587h-7wmj-h5pm in vite (high", "surface npm:web: audited, 1 finding(s)"},
		[]string{"GHSA-67mh-4wv8-2f99", "GHSA-4w7w-66w2-5vf9", "tool-missing:", "db-unreachable:"})
	for _, a := range []string{"audit", "--json", "--audit-level=high", "--package-lock-only", "--include=dev"} {
		if !strings.Contains(" "+strings.Join(strings.Fields(args), " ")+" ", " "+a+" ") {
			t.Fatalf("npm audit ran without %s: %q", a, args)
		}
	}
	if strings.Contains(args, "--omit") || strings.Contains(args, "--production") {
		t.Fatalf("npm audit must audit the whole tree, never omit dev dependencies: %q", args)
	}

	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "web"}})
	w320aWant(t, "moderate only", errb, code, 0, []string{"surface npm:web: audited, 0 finding(s)"}, []string{"finding:"})
}

// The fixture is a real case: next 16.4.4 with GHSA-mfr8-8qww-v76h, a moderate on a production dependency.
func TestAuditDeclaredLevel(t *testing.T) {
	dir := w320aTree(t)
	err, code, args := w320aExec(t, dir, w320aRun{
		npmOut: w320aFixture(t, "npm-next-moderate.json"), npmRC: "1",
		npmProdOut: w320aFixture(t, "npm-next-moderate.json"),
		args:       []string{"--npm", "web", "--npm-prod-level", "moderate"},
	})
	w320aWant(t, "declared level, prod moderate", err, code, 1,
		[]string{"finding: surface npm:web: GHSA-mfr8-8qww-v76h in next (moderate", "surface npm:web: audited, 1 finding(s)"},
		[]string{"tool-missing:", "db-unreachable:"})
	flat := strings.Join(strings.Fields(args), " ")
	for _, a := range []string{"--audit-level=moderate", "--package-lock-only", "--omit=dev"} {
		if !strings.Contains(flat, a) {
			t.Fatalf("the production-only audit must run with %s: %q", a, args)
		}
	}
	if strings.Count(flat, "--include=dev") != 1 || strings.Count(flat, "--omit=dev") != 1 {
		t.Fatalf("a declared level runs the whole-tree audit and one production-only audit, no more: %q", args)
	}

	err, code, _ = w320aExec(t, dir, w320aRun{
		npmOut:     w320aFixture(t, "npm-next-fixed.json"),
		npmProdOut: w320aFixture(t, "npm-next-fixed.json"),
		args:       []string{"--npm", "web", "--npm-prod-level", "moderate"},
	})
	w320aWant(t, "fixed tree", err, code, 0, []string{"surface npm:web: audited, 0 finding(s)"}, []string{"finding:"})

	// Dev dependencies stay at the high threshold.
	err, code, _ = w320aExec(t, dir, w320aRun{
		npmOut: w320aFixture(t, "npm-next-moderate.json"),
		args:   []string{"--npm", "web", "--npm-prod-level", "moderate"},
	})
	w320aWant(t, "dev-only moderate", err, code, 0, []string{"surface npm:web: audited, 0 finding(s)"}, []string{"finding:"})

	err, code, args = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-next-moderate.json"), args: []string{"--npm", "web"}})
	w320aWant(t, "undeclared level", err, code, 0, []string{"surface npm:web: audited, 0 finding(s)"}, []string{"finding:"})
	if flat = strings.Join(strings.Fields(args), " "); strings.Contains(flat, "--omit") || strings.Contains(flat, "prod-level") {
		t.Fatalf("without --npm-prod-level the whole-tree audit alone runs: %q", args)
	}
}

func TestAuditLedgerExempts(t *testing.T) {
	dir := w320aTree(t)
	ledger := w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-1), w320aDay(60)))
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "valid row", errb, code, 0, nil, []string{"finding:", "stale:", "ledger-"})

	// The default ledger is .polyforge/audit-exemptions.conf in the current directory.
	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web"}})
	w320aWant(t, "absent ledger", errb, code, 1, []string{"finding:"}, []string{"ledger-"})
	if err := os.MkdirAll(filepath.Join(dir, ".polyforge"), 0o755); err != nil {
		t.Fatal(err)
	}
	row := w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(0), w320aDay(90)) + "\n"
	if err := os.WriteFile(filepath.Join(dir, ".polyforge", "audit-exemptions.conf"), []byte(row), 0o644); err != nil {
		t.Fatal(err)
	}
	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web"}})
	w320aWant(t, "default ledger, 90-day window", errb, code, 0, nil, []string{"finding:", "ledger-"})

	// The key is advisory plus package.
	ledger = w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite-other", w320aDay(-1), w320aDay(60)))
	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "wrong package", errb, code, 1, []string{"finding: surface npm:web: GHSA-587h-7wmj-h5pm in vite", "stale:"}, nil)
}

func TestAuditLedgerExpired(t *testing.T) {
	dir := w320aTree(t)
	ledger := w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-40), w320aDay(-1)))
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "expired row", errb, code, 1, []string{"ledger-expired:", "finding: surface npm:web: GHSA-587h-7wmj-h5pm"}, []string{"ledger-invalid:"})

	// An expired row alone is reported, never red.
	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "expired row, no finding", errb, code, 0, []string{"ledger-expired:"}, []string{"finding:"})
}

func TestAuditLedgerInvalid(t *testing.T) {
	dir := w320aTree(t)
	cases := map[string]string{
		"missing owner ruling": fmt.Sprintf("exempt=GHSA-587h-7wmj-h5pm|vite|fixture reason||%s|%s", w320aDay(-1), w320aDay(30)),
		"five fields":          fmt.Sprintf("exempt=GHSA-587h-7wmj-h5pm|vite|fixture reason|%s|%s", w320aDay(-1), w320aDay(30)),
		"pipe inside a value":  fmt.Sprintf("exempt=GHSA-587h-7wmj-h5pm|vite|a|b|owner|%s|%s", w320aDay(-1), w320aDay(30)),
		"not an advisory id":   w320aRow("CVE-2026-0001", "vite", w320aDay(-1), w320aDay(30)),
		"bad date":             w320aRow("GHSA-587h-7wmj-h5pm", "vite", "2026-13-01", w320aDay(30)),
		"95-day window":        w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-5), w320aDay(90)),
		"future start":         w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(2), w320aDay(30)),
		"unknown key":          "ignore=GHSA-587h-7wmj-h5pm",
	}
	for label, row := range cases {
		ledger := w320aLedger(t, row)
		errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1", args: []string{"--npm", "web", "--ledger", ledger}})
		w320aWant(t, label, errb, code, 1, []string{"ledger-invalid:", "finding: surface npm:web: GHSA-587h-7wmj-h5pm"}, nil)
	}
	// An invalid row is red even when nothing needs an exemption.
	ledger := w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-5), w320aDay(90)))
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "invalid row, no finding", errb, code, 1, []string{"ledger-invalid:"}, []string{"finding:"})
}

func TestAuditLedgerStale(t *testing.T) {
	dir := w320aTree(t)
	ledger := w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-1), w320aDay(30)))
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "web", "--ledger", ledger}})
	w320aWant(t, "stale row", errb, code, 0, []string{"stale:", "GHSA-587h-7wmj-h5pm|vite"}, []string{"finding:"})
}

func TestAuditToolMissing(t *testing.T) {
	dir := w320aTree(t)
	bin := t.TempDir()
	for _, name := range []string{"python3", "mktemp", "rm", "cat"} {
		p, err := exec.LookPath(name)
		if err != nil {
			t.Fatalf("host tool %s: %v", name, err)
		}
		if err := os.Symlink(p, filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	errb, code, _ := w320aExec(t, dir, w320aRun{path: bin, args: []string{"--npm", "web"}})
	w320aWant(t, "npm absent", errb, code, 1, []string{"tool-missing: npm"}, []string{"db-unreachable:", "finding:", "stale:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{path: bin, args: []string{"--go"}})
	w320aWant(t, "go toolchain absent", errb, code, 1, []string{"tool-missing: go"}, []string{"db-unreachable:", "finding:"})
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("host go: %v", err)
	}
	if err := os.Symlink(goBin, filepath.Join(bin, "go")); err != nil {
		t.Fatal(err)
	}
	errb, code, _ = w320aExec(t, dir, w320aRun{path: bin, args: []string{"--go"}})
	w320aWant(t, "govulncheck absent", errb, code, 1,
		[]string{"tool-missing: govulncheck", "go install golang.org/x/vuln/cmd/govulncheck@v1.10.0"},
		[]string{"db-unreachable:", "finding:"})
	// A valid row is not reported stale when a surface could not be audited.
	ledger := w320aLedger(t, w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-1), w320aDay(30)))
	errb, _, _ = w320aExec(t, dir, w320aRun{path: bin, args: []string{"--npm", "web", "--ledger", ledger}})
	if strings.Contains(errb, "stale:") {
		t.Fatalf("an unaudited surface must not make a row stale:\n%s", errb)
	}
}

func TestAuditDBUnreachable(t *testing.T) {
	dir := w320aTree(t)
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-error.json"), npmRC: "1", args: []string{"--npm", "web"}})
	w320aWant(t, "npm registry down", errb, code, 1, []string{"db-unreachable: surface npm:web", "ECONNREFUSED"}, []string{"tool-missing:", "finding:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{
		govulnOut: w320aFixture(t, "govulncheck-dbdown.json"), govulnErr: w320aFixture(t, "govulncheck-dbdown.err"), govulnRC: "1",
		args: []string{"--go"},
	})
	w320aWant(t, "vuln db down", errb, code, 1, []string{"db-unreachable: surface go:.", "fetching vulnerabilities"}, []string{"tool-missing:", "finding:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{
		govulnOut: w320aFixture(t, "govulncheck-clean.json"), govulnRC: "1",
		args: []string{"--go"},
	})
	w320aWant(t, "govulncheck error", errb, code, 1, []string{"audit-deps: surface go:."}, []string{"db-unreachable:", "tool-missing:", "finding:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "absent"}})
	w320aWant(t, "absent npm dir", errb, code, 1, []string{"audit-deps: surface npm:absent"}, nil)
}

// Symbol mode also reports module- and package-level findings; only a reachable symbol counts.
func TestAuditGoReachability(t *testing.T) {
	dir := w320aTree(t)
	errb, code, args := w320aExec(t, dir, w320aRun{govulnOut: w320aFixture(t, "govulncheck-reachable.json"), args: []string{"--go"}})
	w320aWant(t, "reachable", errb, code, 1,
		[]string{"finding: surface go:.: GO-2026-5320 in example.com/reached", "surface go:.: audited, 1 finding(s)"},
		[]string{"GO-2026-4970"})
	if !strings.HasPrefix(args, "GOWORK=off -json ./...") {
		t.Fatalf("govulncheck must run as GOWORK=off govulncheck -json ./..., got %q", args)
	}
	ledger := w320aLedger(t, w320aRow("GO-2026-5320", "example.com/reached", w320aDay(-1), w320aDay(30)))
	errb, code, _ = w320aExec(t, dir, w320aRun{govulnOut: w320aFixture(t, "govulncheck-reachable.json"), args: []string{"--go", "--ledger", ledger}})
	w320aWant(t, "reachable exempted", errb, code, 0, nil, []string{"finding:", "stale:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{govulnOut: w320aFixture(t, "govulncheck-clean.json"), args: []string{"--go"}})
	w320aWant(t, "clean", errb, code, 0, []string{"surface go:.: audited, 0 finding(s)"}, []string{"finding:"})
	errb, code, _ = w320aExec(t, dir, w320aRun{
		govulnOut: w320aFixture(t, "govulncheck-clean.json"), npmOut: w320aFixture(t, "npm-high.json"), npmRC: "1",
		args: []string{"--go", "--npm", "web"},
	})
	w320aWant(t, "two surfaces", errb, code, 1, []string{"surface go:.: audited", "finding: surface npm:web"}, nil)
}

// The source is the registry npm is configured for, and vuln.go.dev for Go. A surface that was not audited
// prints no fetch line.
func TestAuditFetchLine(t *testing.T) {
	dir := w320aTree(t)
	errb, code, _ := w320aExec(t, dir, w320aRun{npmOut: w320aFixture(t, "npm-moderate.json"), args: []string{"--npm", "web"}})
	w320aWant(t, "npm surface", errb, code, 0, []string{"surface npm:web: audited, 0 finding(s)"}, []string{"finding:"})
	fetched := regexp.MustCompile(`surface npm:web: advisories fetched 20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z from https://registry\.npmjs\.org/`)
	if !fetched.MatchString(errb) {
		t.Fatalf("the npm surface must print one advisories-fetched line with a UTC time and the registry:\n%s", errb)
	}
	if i, j := strings.Index(errb, "advisories fetched"), strings.Index(errb, "audited,"); i < 0 || j < i {
		t.Fatalf("the fetched line precedes the surface summary:\n%s", errb)
	}

	errb, code, _ = w320aExec(t, dir, w320aRun{govulnOut: w320aFixture(t, "govulncheck-clean.json"), args: []string{"--go"}})
	w320aWant(t, "go surface", errb, code, 0, []string{"surface go:.: audited, 0 finding(s)"}, nil)
	if !regexp.MustCompile(`surface go:\.: advisories fetched 20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z from https://vuln\.go\.dev`).MatchString(errb) {
		t.Fatalf("the go surface must print one advisories-fetched line naming vuln.go.dev:\n%s", errb)
	}

	errb, _, _ = w320aExec(t, dir, w320aRun{
		govulnOut: w320aFixture(t, "govulncheck-clean.json"), npmOut: w320aFixture(t, "npm-moderate.json"),
		args: []string{"--go", "--npm", "web"},
	})
	if n := strings.Count(errb, "advisories fetched"); n != 2 {
		t.Fatalf("two audited surfaces print two fetched lines, got %d:\n%s", n, errb)
	}
	bin := t.TempDir()
	for _, name := range []string{"python3", "mktemp", "rm", "cat", "date"} {
		p, err := exec.LookPath(name)
		if err != nil {
			t.Fatalf("host tool %s: %v", name, err)
		}
		if err := os.Symlink(p, filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	errb, _, _ = w320aExec(t, dir, w320aRun{path: bin, args: []string{"--npm", "web"}})
	if strings.Contains(errb, "advisories fetched") {
		t.Fatalf("a surface that was not audited prints no fetched line:\n%s", errb)
	}
}

// --npm-prod-level only tightens, so high, critical and garbage are refused. Each value comes with a surface
// named: otherwise the no-surface error would hide a missing value check.
func TestAuditUsage(t *testing.T) {
	dir := w320aTree(t)
	for _, args := range [][]string{nil, {"--skip"}, {"--npm"}, {"--npm-prod-level"}} {
		err, code, _ := w320aExec(t, dir, w320aRun{args: args})
		if code != 2 {
			t.Fatalf("args %q: exit %d, want 2 (usage); stderr:\n%s", args, code, err)
		}
	}
	for _, val := range []string{"high", "critical", "severe"} {
		err, code, _ := w320aExec(t, dir, w320aRun{args: []string{"--npm", "web", "--npm-prod-level", val}})
		if code != 2 || !strings.Contains(err, "audit-deps: --npm-prod-level must be moderate or low") {
			t.Fatalf("--npm-prod-level %s: exit %d, want 2 with the value rejection; stderr:\n%s", val, code, err)
		}
	}
}
