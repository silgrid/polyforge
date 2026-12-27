// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func w320AuditCmd(surfaces string) string { return "sh tools/audit-deps" + surfaces }
func w320aeAudits(r stepPlan) []planCommand {
	var out []planCommand
	for _, c := range r.Commands {
		if c.Name == "audit" || strings.Contains(c.script(), "audit-deps") {
			out = append(out, c)
		}
	}
	return out
}

// w320aeRequireAudit asserts the report ends in exactly one audit command of
// the documented shape.
func w320aeRequireAudit(t *testing.T, label string, r stepPlan, wantCmd string) {
	t.Helper()
	audits := w320aeAudits(r)
	if len(audits) != 1 {
		t.Fatalf("%s: want exactly one audit command, got %+v", label, r.Commands)
	}
	last := r.Commands[len(r.Commands)-1]
	if last.Name != "audit" || last.Phase != "full" || last.script() != wantCmd ||
		len(last.RequiresEnv) != 0 || len(last.RequiresCmd) != 0 || last.Timeout != nil {
		t.Fatalf("%s: the last command must be the audit gate %q (phase full, source default, no prerequisites, null timeout), got %+v", label, wantCmd, last)
	}
}

func w320aeRequireNoAudit(t *testing.T, label string, r stepPlan) {
	t.Helper()
	if a := w320aeAudits(r); len(a) != 0 {
		t.Fatalf("%s: no audit command may be reported, got %+v", label, a)
	}
}

// TestAuditEngineGoWithNpmTree: a Go repository with npm lockfiles under
// subdirectories gets `--go --npm <dir>...` (sorted, node_modules/ skipped),
// in the JSON report and the line report alike, on the full tier only.
func TestAuditEngineGoWithNpmTree(t *testing.T) {
	files := w25e2eGoModule("fixture.test/w320")
	files["tools/audit-deps"] = ""
	files["webui/package.json"] = "{\"name\":\"webui\"}\n"
	files["webui/package-lock.json"] = "{\"lockfileVersion\":3}\n"
	files["tools/site/npm-shrinkwrap.json"] = "{\"lockfileVersion\":3}\n"
	files["webui/node_modules/dep/package-lock.json"] = "{\"lockfileVersion\":3}\n"
	dir, _ := w25e2eFixture(t, files)
	want := w320AuditCmd(" --go --npm 'tools/site' --npm 'webui'")
	w320aeRequireAudit(t, "Go + npm trees, --full", projectPlan(t, dir, "origin/main", "full"), want)

	// The scoped tier (empty diff here) carries no audit.
	w320aeRequireNoAudit(t, "scoped", projectPlan(t, dir, "origin/main", "light"))
	// A change that forces full carries it.
	w25e2eWrite(t, dir, "go.mod", "module fixture.test/w320\n\ngo 1.22\n")
	w25e2eCommit(t, dir, "change go.mod")
	r := projectPlan(t, dir, "origin/main", "light")
	if !r.full() {
		t.Fatalf("a go.mod change must be full, got %q", r.phase(""))
	}
	w320aeRequireAudit(t, "go.mod change", r, want)
	// exclude= does not narrow the audited surfaces.
	w25e2eWrite(t, dir, ".polyforge/verify-scope.conf", "exclude=webui/*\nexclude=package-lock.json\n")
	w25e2eCommit(t, dir, "exclude the npm tree")
	w320aeRequireAudit(t, "exclude= present", projectPlan(t, dir, "origin/main", "full"), want)
}

// TestAuditEngineNpmTrees: an npm repository with a root and a nested
// lockfile gets `--npm '.' --npm 'demo'`; an npm repository with no lockfile
// gets no audit (the lockfile is the audited tree).
func TestAuditEngineNpmTrees(t *testing.T) {
	files := map[string]string{
		"package.json":           "{\n  \"name\": \"w320-npm\",\n  \"scripts\": {\"lint\": \"eslint .\"}\n}\n",
		"package-lock.json":      "{\"lockfileVersion\":3}\n",
		"demo/package.json":      "{\"name\":\"demo\"}\n",
		"demo/package-lock.json": "{\"lockfileVersion\":3}\n",
		"lib/a.ts":               "export const a = 1;\n",
		"tools/audit-deps":       "",
	}
	dir, _ := w25e2eFixture(t, files)
	w320aeRequireAudit(t, "npm root + demo", projectPlan(t, dir, "origin/main", "full"), w320AuditCmd(" --npm '.' --npm 'demo'"))

	delete(files, "package-lock.json")
	delete(files, "demo/package-lock.json")
	bare, _ := w25e2eFixture(t, files)
	w320aeRequireNoAudit(t, "npm without a lockfile", projectPlan(t, bare, "origin/main", "full"))
}

// TestAuditEngineNoAnalyzer: stack=none, an unsupported tree and an
// ambiguous one report no audit even with a lockfile present; a docs-only
// fast plan never carries it either.
func TestAuditEngineNoAnalyzer(t *testing.T) {
	lock := "{\"lockfileVersion\":3}\n"
	none, _ := w25e2eFixture(t, map[string]string{
		"package.json":                 "{\"name\":\"x\"}\n",
		"package-lock.json":            lock,
		".polyforge/verify-scope.conf": "stack=none\nfull_command=echo full\n",
		"tools/audit-deps":             "",
	})
	w320aeRequireNoAudit(t, "stack=none", projectPlan(t, none, "origin/main", "full"))
	unsupported, _ := w25e2eFixture(t, map[string]string{"web/package-lock.json": lock, "README.md": "x\n", "tools/audit-deps": ""})
	w320aeRequireNoAudit(t, "unsupported", projectPlan(t, unsupported, "origin/main", "full"))
	files := w25e2eGoModule("fixture.test/w320amb")
	files["tools/audit-deps"] = ""
	files["package.json"] = "{\"name\":\"x\"}\n"
	files["package-lock.json"] = lock
	ambiguous, _ := w25e2eFixture(t, files)
	w320aeRequireNoAudit(t, "ambiguous", projectPlan(t, ambiguous, "origin/main", "full"))

	docsOnly := w25e2eGoModule("fixture.test/w320docs")
	docsOnly["tools/audit-deps"] = ""
	docsOnly[".polyforge/verify-scope.conf"] = "stack=go\nfast_gate=echo FAST\n"
	ddir, _ := w25e2eFixture(t, docsOnly)
	w25e2eWrite(t, ddir, "docs/readme.md", "changed\n")
	w25e2eCommit(t, ddir, "doc change")
	w320aeRequireNoAudit(t, "a docs-only fast plan", projectPlan(t, ddir, "origin/main", "fast"))
}

// TestAuditEngineDeclaredLevel: the one conf key that reaches the audit
// gate is audit_prod_level, and it only tightens. A declared moderate or low
// appends --npm-prod-level <level> to the engine's audit command, after the
// surfaces and before the ledger; without the key — and for every value that
// does not tighten (empty, high, critical, garbage) — the command stays
// byte-identical, so a repository that declares nothing is unaffected; a
// second declaration is diagnosed and ignored, the first valid one wins
// (AC1: the integrate lane's full gate runs exactly this command).
func TestAuditEngineDeclaredLevel(t *testing.T) {
	files := w25e2eGoModule("fixture.test/w320lvl")
	files["tools/audit-deps"] = ""
	files["web/package.json"] = "{\"name\":\"web\"}\n"
	files["web/package-lock.json"] = "{\"lockfileVersion\":3}\n"
	base := " --go --npm 'web'"

	for _, level := range []string{"moderate", "low"} {
		files[".polyforge/verify-scope.conf"] = "stack=go\naudit_prod_level=" + level + "\n"
		dir, _ := w25e2eFixture(t, files)
		w320aeRequireAudit(t, "declared "+level, projectPlan(t, dir, "origin/main", "full"),
			w320AuditCmd(base)+" --npm-prod-level "+level)
	}

	// Undeclared and every non-tightening value: byte-identical, diagnosed.
	wantPlain := w320AuditCmd(base)
	cases := []struct {
		name, conf string
		diag       string
	}{
		{"undeclared", "stack=go\n", ""},
		{"empty", "stack=go\naudit_prod_level=\n", "conf rejects an empty audit_prod_level"},
		{"high", "stack=go\naudit_prod_level=high\n", "conf rejects audit_prod_level 'high'"},
		{"critical", "stack=go\naudit_prod_level=critical\n", "conf rejects audit_prod_level 'critical'"},
		{"garbage", "stack=go\naudit_prod_level=severe\n", "conf rejects audit_prod_level 'severe'"},
		{"a second one", "stack=go\naudit_prod_level=moderate\naudit_prod_level=low\n", "conf ignores a second audit_prod_level"},
	}
	for _, c := range cases {
		files[".polyforge/verify-scope.conf"] = c.conf
		dir, _ := w25e2eFixture(t, files)
		r := projectPlan(t, dir, "origin/main", "full")
		want := wantPlain
		if c.name == "a second one" {
			// the first declaration wins, exactly as every other single key
			want = w320AuditCmd(base) + " --npm-prod-level moderate"
		}
		w320aeRequireAudit(t, c.name, r, want)
		if c.diag != "" && !strings.Contains(strings.Join(r.Diagnostics, "\n"), c.diag) {
			t.Fatalf("%s: the declaration must be diagnosed with %q:\n%s", c.name, c.diag, strings.Join(r.Diagnostics, "\n"))
		}
	}
}

// TestAuditEngineConfCannotReach: a conf full_command= replacement keeps
// the audit as the last command; a check named audit or audit-* is diagnosed
// and ignored; a check_* line naming audit binds nothing to it.
func TestAuditEngineConfCannotReach(t *testing.T) {
	files := w25e2eGoModule("fixture.test/w320conf")
	files["tools/audit-deps"] = ""
	files[".polyforge/verify-scope.conf"] = "" +
		"fast_gate=echo fast\n" +
		"full_command=echo replaced-full\n" +
		"check=audit|full|true\n" +
		"check=audit-lite|fast|true\n" +
		"check_requires_cmd=audit|no-such-tool\n" +
		"check_requires_env=audit|NO_SUCH_VAR\n" +
		"check_timeout=audit|1s\n"
	dir, _ := w25e2eFixture(t, files)
	r := projectPlan(t, dir, "origin/main", "full")
	want := w320AuditCmd(" --go")
	w320aeRequireAudit(t, "conf replacement", r, want)
	var cmds []string
	for _, c := range r.Commands {
		cmds = append(cmds, c.Name+":"+c.script())
	}
	if !reflect.DeepEqual(cmds, []string{"fast-1:echo fast", "full-1:echo replaced-full", "audit:" + want}) {
		t.Fatalf("the conf's commands then the audit gate, got %q", cmds)
	}
	diags := strings.Join(r.Diagnostics, "\n")
	for _, name := range []string{"audit", "audit-lite"} {
		if !strings.Contains(diags, "conf rejects check name '"+name+"' (reserved for the engine's dependency-audit gate)") {
			t.Fatalf("a check named %s must be diagnosed as reserved:\n%s", name, diags)
		}
	}
	for _, key := range []string{"check_requires_cmd", "check_requires_env", "check_timeout"} {
		if !strings.Contains(diags, "conf ignores "+key+" for 'audit'") {
			t.Fatalf("%s naming audit must be diagnosed and ignored:\n%s", key, diags)
		}
	}
}

// TestAuditEngineSelection: an opted-in repository's carries selection
// replaces the full e2e tail, never the audit; full_commands (the bar a
// delivery re-runs) ends in it too.
func TestAuditEngineSelection(t *testing.T) {
	files := w260SelNpmFiles()
	files["tools/audit-deps"] = ""
	files["package-lock.json"] = "{\"lockfileVersion\":3}\n"
	dir, _ := w25e2eFixture(t, files)
	w25e2eWrite(t, dir, "components/Panel.tsx", "export const Panel = 2;\n")
	w25e2eCommit(t, dir, "change the panel")
	r := projectPlan(t, dir, "origin/main", "full")
	want := w320AuditCmd(" --npm '.'")
	w320aeRequireAudit(t, "carries selection", r, want)
	if !reflect.DeepEqual(r.phase("full"), []string{"npm run test:e2e:all -- e2e/panel.mjs e2e/smoke-core.mjs e2e/smoke-jobs.mjs", want}) {
		t.Fatalf("expected carries then audit: %+v", r.Commands)
	}
}
func w320aeRunPlanned(t *testing.T, top, nestedRel, planned string) (string, int) {
	t.Helper()
	env := []string{
		"PATH=" + w320aFixture(t, "bin") + string(os.PathListSeparator) + os.Getenv("PATH"),
		"W320_NPM_OUT=" + w320aFixture(t, "npm-high.json"), "W320_NPM_RC=1",
		"W320_GOVULN_OUT=" + w320aFixture(t, "govulncheck-clean.json"),
	}
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if k == "PATH" || strings.HasPrefix(k, "W320_") || k == "NODE_ENV" {
			continue
		}
		env = append(env, kv)
	}
	cmd := exec.Command("bash", "-c", "cd "+nestedRel+" && "+planned)
	cmd.Dir = top
	cmd.Env = env
	var errb strings.Builder
	cmd.Stderr = &errb
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("run the planned audit %q: %v", planned, err)
		}
		code = ee.ExitCode()
	}
	return errb.String(), code
}

// w320LevelOf answers the audit_prod_level an engine root's conf declares,
// as the audit-command suffix it produces ("" when undeclared or unreadable)
// — a report of a tree built from a conf that declares a level carries it.
func w320LevelOf(t *testing.T, engineRoot string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(engineRoot, ".polyforge", "verify-scope.conf"))
	if err != nil {
		return ""
	}
	for _, ln := range strings.Split(string(raw), "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(ln), "audit_prod_level="); ok && v != "" {
			return " --npm-prod-level " + strings.TrimSpace(v)
		}
	}
	return ""
}

// w320aeShippedLevel answers the shipped conf's declared audit_prod_level
// as the audit-command suffix it produces ("" when undeclared): a fixture
// built from the repository's own conf expects exactly what that conf
// declares (the repository declares moderate).
func w320aeShippedLevel(t *testing.T) string {
	t.Helper()
	return w320LevelOf(t, w25e2eRoot(t))
}

// TestAuditEngineNestedRootReadsTopLedger: at a nested engine root (a
// subdirectory with its own conf, whose commands run behind `cd <root> &&`)
// the audit reads the repository's one exemption ledger, at the top of the
// git work tree: the engine passes it as --ledger relative to the nested
// root (one ../ per segment, so the same command reads a baseline work
// tree's ledger too), while the top's own audit stays byte-identical (its
// default path already is the top's ledger). The real trigger is a change to
// the nested package manifest: the nested root's light report falls back to
// full and its full plan, the audit included, runs. Run as planned, the
// command honours a row of the top's ledger; with the top's ledger absent
// nothing is exempt, and a ledger under the nested root is not the
// repository's.
func TestAuditEngineNestedRootReadsTopLedger(t *testing.T) {
	lock := "{\"lockfileVersion\":3}\n"
	files := w366Files(t)
	files["pi-web/package-lock.json"] = lock
	files["pi-web/demo/package.json"] = "{\"name\":\"demo\"}\n"
	files["pi-web/demo/package-lock.json"] = lock
	files["tools/site/.polyforge/verify-scope.conf"] = "stack=npm\n"
	files["tools/site/package.json"] = "{\"name\":\"site\"}\n"
	files["tools/site/package-lock.json"] = lock
	row := w320aRow("GHSA-587h-7wmj-h5pm", "vite", w320aDay(-1), w320aDay(60)) + "\n"
	files[".polyforge/audit-exemptions.conf"] = row
	helper, err := os.ReadFile(filepath.Join(w25e2eRoot(t), "tools", "audit-deps"))
	if err != nil {
		t.Fatal(err)
	}
	files["tools/audit-deps"] = string(helper)
	dir, base := w25e2eFixture(t, files)

	nested := filepath.Join(dir, "pi-web")

	// The trigger: a nested manifest change makes the nested light report full.
	w25e2eWrite(t, dir, "pi-web/package.json",
		"{\n  \"name\": \"w366-nested\",\n  \"scripts\": {\"lint\": \"eslint .\", \"test:e2e:all\": \"node e2e/all.mjs\", \"x\": \"true\"}\n}\n")
	w25e2eWrite(t, dir, "tools/site/package.json", `{"name":"updated"}`)
	w25e2eCommit(t, dir, "change the nested manifest")
	r := projectPlan(t, nested, base, "light")
	if !r.full() || len(r.Commands) == 0 {
		t.Fatalf("a nested manifest change must make the nested light report full, got %q %+v", r.phase(""), r.Commands)
	}
	planned := r.Commands[len(r.Commands)-1].script()

	// Run as planned: the top's row exempts the finding in both nested trees.
	errb, code := w320aeRunPlanned(t, dir, "pi-web", planned)
	if code != 0 || strings.Contains(errb, "finding:") || strings.Contains(errb, "ledger-") || strings.Contains(errb, "stale:") {
		t.Fatalf("the nested audit %q must honour the top's ledger row (exit 0, no finding:): exit %d\n%s", planned, code, errb)
	}
	wantNested := "sh ../tools/audit-deps --go --npm '.' --npm 'demo' --ledger '../.polyforge/audit-exemptions.conf'"
	w320aeRequireAudit(t, "pi-web/ manifest change, --light", r, wantNested)
	w320aeRequireAudit(t, "pi-web/, --full", projectPlan(t, nested, "origin/main", "full"), wantNested)
	w320aeRequireAudit(t, "tools/site/, --full", projectPlan(t, filepath.Join(dir, "tools", "site"), "origin/main", "full"),
		"sh ../../tools/audit-deps --npm '.' --ledger '../../.polyforge/audit-exemptions.conf'")

	// The top: unchanged, no --ledger.
	w320aeRequireAudit(t, "the top, --full", projectPlan(t, dir, "origin/main", "full"),
		w320AuditCmd(" --go --npm 'pi-web' --npm 'pi-web/demo' --npm 'tools/site'")+w320aeShippedLevel(t))

	// The top's ledger absent: nothing is exempt, and a ledger under the
	// nested root is not the repository's.
	if err := os.Remove(filepath.Join(dir, ".polyforge", "audit-exemptions.conf")); err != nil {
		t.Fatal(err)
	}
	w25e2eWrite(t, dir, "pi-web/.polyforge/audit-exemptions.conf", row)
	errb, code = w320aeRunPlanned(t, dir, "pi-web", planned)
	if code != 1 || !strings.Contains(errb, "finding: surface npm:.: GHSA-587h-7wmj-h5pm") ||
		!strings.Contains(errb, "finding: surface npm:demo: GHSA-587h-7wmj-h5pm") {
		t.Fatalf("with the top's ledger absent the nested audit must be red on both trees (a nested ledger exempts nothing): exit %d\n%s", code, errb)
	}
}
