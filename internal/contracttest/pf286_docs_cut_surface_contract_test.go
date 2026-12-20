package test

// carries: docs/*.md, docs/reference/*.md, docs/zh/*.md
//
// The dev.29 cut surface: the verbs,
// flags, routes and host mechanisms dev.29 deletes — plan-arch §4.2 (the
// daemon process, `pf supervise`, tmux, darwin and the host-installed
// pf), cut-list §1.3–§1.5 with the owner's O1–O6 rulings, TS-SPLIT §9.1
// and the E0 route table's CUT_ROUTES — must not be taught by any live
// page of the documentation set. A page may still say a thing was
// removed in prose; it never names a removed verb, flag or route as
// something to run or call.
//
// Out of scope, each with its reason:
//   - docs/upgrade.md: append-only history (AGENTS.md "Coupled
//     obligations"); its released sections keep their bytes;
//   - docs/design/: design records (archive/ is history; the live ones
//     are judged by check-xrefs.py, not here).

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

var retiredCommands = regexp.MustCompile(`\bpf\s+(?:--(?:json|version)\s+|--(?:config|socket|user|profile)(?:=|\s+)\S+\s+)*(?:params|config|init|cell|users|api-keys|machines|projects|backup|whoami|ops\s+(?:status|pull|max|drain)|workflows\s+(?:simulate|diff|check)|step\s+(?:lock-check|heavy))\b`)

// pf286CutSurface is one removed surface: the pattern a live page may not
// carry and where the removal was decided.
var pf286CutSurface = []struct {
	what, source string
	re           *regexp.Regexp
}{
	{"`pf daemon` (every subcommand)", "plan-arch §4.2", regexp.MustCompile(`\bpf (?:--json )?daemon\b|\bdaemon ensure\b`)},
	{"`pf supervise`", "plan-arch §4.2", regexp.MustCompile(`\bpf supervise\b`)},
	{"`pf components`", "plan-arch §4.2", regexp.MustCompile(`\bpf components\b`)},
	{"`pf migrate cell-layout`", "plan-arch §4.2", regexp.MustCompile(`\bpf migrate\b|\bmigrate cell-layout\b`)},
	{"retired command", "pf help", retiredCommands},
	{"`pf profile`", "cut-list O1", regexp.MustCompile(`\bpf profile\b`)},
	{"`pf config migrate|reload|workspace`", "cut-list D6, M5; TS-SPLIT §9.1 K-2", regexp.MustCompile("\\bpf (?:--\\S+ (?:\\S+ )?)*config (?:migrate|reload|workspace)\\b|`config (?:migrate|reload|workspace)(?:`| -)")},
	{"`--expect-state`", "TS-SPLIT §9.1 K-3", regexp.MustCompile(`--expect-state\b`)},
	{"`pf ops role|shutdown|models|unclassified`", "cut-list D3, Y1, Y2; R2", regexp.MustCompile(`\bops (?:role|shutdown|models|unclassified)\b`)},
	{"`pf task spawn`", "cut-list D10", regexp.MustCompile(`\btask spawn\b`)},
	{"`pf msg analyze|prompt`", "cut-list D2", regexp.MustCompile(`\bmsg (?:analyze|prompt)\b`)},
	{"`pf watch decisions|dismiss`", "cut-list D1", regexp.MustCompile(`\bwatch (?:decisions|dismiss)\b`)},
	{"`pf watch --demand`", "cut-list D4", regexp.MustCompile(`--demand\b`)},
	{"`pf doctor --harness`", "TS-SPLIT §9.1 K-1", regexp.MustCompile(`\bpf(?:\s+--json)?\s+doctor\b[^\n]*--harness(?:[^-\w]|$)`)},
	{"`pf doctor --prune-chat-state|--fix-harness-prompts|--fix-install-layout`", "cut-list D7, Y3", regexp.MustCompile(`--prune-chat-state\b|--fix-harness-prompts\b|--fix-install-layout\b`)},
	{"a removed station route", "E0 CUT_ROUTES", regexp.MustCompile("`/(?:decisions(?:/dismiss)?|shutdown|models|ops/unclassified|ops/restart|machine/role|task/spawn|messages/\\{id\\}/(?:analyze|prompt)|profiles/\\{profile\\}/cleanup)`|(?:GET|POST) /(?:decisions|shutdown|models|ops/unclassified|ops/restart|machine/role|task/spawn)\\b|(?:PATCH|DELETE) `?/profiles/\\{profile\\}")},
	{"the process-tree identity's peer credential", "plan-arch §3 (tokens)", regexp.MustCompile(`(?i)peer[- ]cred`)},
	{"the Pi capability probe's `pi_flag`", "cut-list M3 (HX2)", regexp.MustCompile(`\bpi_flag\b`)},
	{"tmux", "plan-arch §4.2", regexp.MustCompile(`(?i)\btmux\b`)},
	{"darwin (the native macOS pf)", "plan-arch §4.2", regexp.MustCompile(`(?i)\bpf[-_ ]darwin\b|\bdarwin\b(?:[^-\w]|$)`)},
	{"the host installer `tools/install.sh`", "plan-arch §4.2", regexp.MustCompile(`\binstall\.sh\b`)},
}

// pf286LivePages answers every live page the cut-surface rule judges.
func pf286LivePages(t *testing.T) []string {
	t.Helper()
	root := v1Root(t)
	var pages []string
	for _, glob := range []string{"docs/*.md", "docs/reference/*.md", "docs/zh/*.md"} {
		m, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(glob)))
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range m {
			rel, _ := filepath.Rel(root, p)
			rel = filepath.ToSlash(rel)
			if rel == "docs/upgrade.md" {
				continue
			}
			pages = append(pages, rel)
		}
	}
	sort.Strings(pages)
	if len(pages) < 17 {
		t.Fatalf("the cut-surface rule found only %d live pages — the scan lost its subject: %v", len(pages), pages)
	}
	return pages
}

// TestDocsTeachNoCutSurface: no live page names a removed verb,
// flag, route or host mechanism.
func TestDocsTeachNoCutSurface(t *testing.T) {
	root := v1Root(t)
	var hits []string
	for _, rel := range pf286LivePages(t) {
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(raw), "\n") {
			for _, c := range pf286CutSurface {
				if m := c.re.FindString(line); m != "" {
					hits = append(hits, rel+":"+strconv.Itoa(i+1)+": "+c.what+" ("+c.source+"): "+strings.TrimSpace(m))
				}
			}
		}
	}
	if len(hits) > 0 {
		t.Fatalf("%d line(s) of the live documentation still teach a removed surface:\n%s", len(hits), strings.Join(hits, "\n"))
	}
}

// TestCutSurfacePatternsBite: each pattern matches the surface it
// names, so a typo cannot pass the rule vacuously.
func TestCutSurfacePatternsBite(t *testing.T) {
	samples := []string{
		"run `pf daemon ensure`", "`pf supervise`", "`pf components status`", "`pf migrate cell-layout`",
		"`pf cell add x`", "`pf profile`", "`pf config reload`", "`--expect-state`", "`pf ops role interactive`",
		"`pf task spawn`", "`pf msg analyze 3`", "`pf watch decisions`", "`--demand`", "`pf doctor --harness`",
		"`--prune-chat-state`", "| POST | `/task/spawn` |", "its UDS peer credential", "class pi_flag",
		"the tmux loop", "pf-darwin-arm64", "tools/install.sh",
	}
	if len(samples) != len(pf286CutSurface) {
		t.Fatalf("%d samples for %d patterns", len(samples), len(pf286CutSurface))
	}
	for i, c := range pf286CutSurface {
		if !c.re.MatchString(samples[i]) {
			t.Errorf("pattern %q (%s) does not match its sample %q", c.re, c.what, samples[i])
		}
	}
	for _, cut := range []string{"the `pf` darwin binaries", "macOS (Darwin)"} {
		matched := false
		for _, c := range pf286CutSurface {
			if c.re.MatchString(cut) {
				matched = true
				break
			}
		}
		if !matched {
			t.Errorf("no cut-surface pattern matches %q", cut)
		}
	}
	for _, cut := range []string{
		"`pf config set server`", "`pf ops status`", "`pf cell list`", "`pf --json cell list`",
		"pf params 1", "pf init", "pf users", "pf api-keys", "pf machines", "pf projects", "pf backup", "pf whoami",
		"pf --profile alpha ops pull", "pf ops max", "pf ops drain", "pf workflows simulate", "pf workflows diff",
		"pf workflows check", "pf step lock-check", "pf step heavy",
	} {
		if !retiredCommands.MatchString(cut) {
			t.Errorf("retired command accepted: %q", cut)
		}
	}
	for _, keep := range []string{
		"`--harness-dir`", "`POST /config/reload`", "`GET /status`", "`/task/analysis-write`",
		"`pf --profile alpha queue`", "the station's `daemon.sock`", "`config reload: the [workspace] mapping conflicts`", "`pf watch <wi> --once`",
		"pf aihub init", "pf --config config.toml override", "pf ops end-session", "pf ops envs", "pf --json watch --host",
		"pf workflows validate", "pf step run --heavy", "pf msg inbox",
		"`darwin-arm64` package key", "`darwin_arm64.json` manifest", "`pf agent list --harness x`", "`pf agent show --member a --harness x`",
	} {
		for _, c := range pf286CutSurface {
			if c.re.MatchString(keep) {
				t.Errorf("pattern %q (%s) also matches a kept surface %q", c.re, c.what, keep)
			}
		}
	}
}
