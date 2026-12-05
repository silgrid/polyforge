// carries: apps/workstation/migrate-v02/*.mjs, packages/pf-cli/src/kernel/*, packages/pf-cli/src/verbs/*

package test

// w286_migration_pf_verbs_test.go (polyforge#286 dev.29 CELLLIST): the
// contract that every pf verb the Bundle's v0.2 → v0.3 migration scripts
// call is one the pf under test dispatches. It runs the built pf, so it is
// an acceptance test of this package, not a whole-repo contract scan
// (internal/contracttest reads repository files only). The scripts' own unit tests run them against a
// fake pf (apps/workstation/migrate-v02/test/import-fake-pf.mjs) that
// answers whatever they ask — it kept answering `cell list` after dev.29's
// pf had dropped the whole `cell` verb, and the migration only failed in
// its end-to-end run. Here each call site's verb (and action) is read off
// the scripts and handed to the real pf with no station behind it: the
// answer may be any refusal but "unknown command / action / subcommand".

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// migScripts are the migration scripts the Bundle runs (station-side
// `migration-scripts.ts` resolves them from this directory).
var migScripts = []string{
	"apps/workstation/migrate-v02/import-v02.mjs",
	"apps/workstation/migrate-v02/export-v02.mjs",
}

// migPfCallOpen matches the opening of a pf argv literal in the scripts:
// `pf([` / `ctx.pf([` (import's runner), `runPfJson(ctx, [` (export's)
// and `const args = [` (an argv built first, then handed to pf).
var migPfCallOpen = regexp.MustCompile(`(?:\bpf\(|\brunPfJson\(ctx,\s*|\bconst args = )\[`)

// migUnknown is how pf refuses a verb or action it does not dispatch.
var migUnknown = regexp.MustCompile(`unknown (command|action|subcommand)`)

// migArrayElems splits the JS array literal starting right after its '['
// at src[i:] into its top-level elements (raw text), honouring quotes and
// nested brackets.
func migArrayElems(src string, i int) []string {
	var out []string
	depth := 0
	start := i
	for ; i < len(src); i++ {
		switch c := src[i]; c {
		case '\'', '"', '`':
			for i++; i < len(src) && src[i] != c; i++ {
				if src[i] == '\\' {
					i++
				}
			}
		case '(', '[', '{':
			depth++
		case ')', '}':
			depth--
		case ']':
			if depth == 0 {
				return append(out, strings.TrimSpace(src[start:i]))
			}
			depth--
		case ',':
			if depth == 0 {
				out = append(out, strings.TrimSpace(src[start:i]))
				start = i + 1
			}
		}
	}
	return out
}

// migLiteral answers a plain string literal's value ('…' or "…", no
// escapes, no template) and whether elem is one.
func migLiteral(elem string) (string, bool) {
	if len(elem) >= 2 && (elem[0] == '\'' || elem[0] == '"') && elem[len(elem)-1] == elem[0] &&
		!strings.ContainsAny(elem[1:len(elem)-1], `\'"`) {
		return elem[1 : len(elem)-1], true
	}
	return "", false
}

// migCommands answers the distinct commands ("verb" or "verb action") the
// scripts call pf with, each with one call site; a call whose verb is not
// a literal fails the test (nothing could be checked about it).
func migCommands(t *testing.T) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, rel := range migScripts {
		raw, err := os.ReadFile(filepath.Join(v1Root(t), rel))
		if err != nil {
			t.Fatal(err)
		}
		src := string(raw)
		for _, loc := range migPfCallOpen.FindAllStringIndex(src, -1) {
			elems := migArrayElems(src, loc[1])
			site := rel + ":" + strconv.Itoa(strings.Count(src[:loc[0]], "\n")+1)
			for len(elems) > 0 {
				if v, _ := migLiteral(elems[0]); v == "--profile" && len(elems) > 1 {
					elems = elems[2:]
				} else if v == "--json" {
					elems = elems[1:]
				} else {
					break
				}
			}
			if len(elems) == 0 || elems[0] == "" {
				continue // an empty argv literal
			}
			verb, ok := migLiteral(elems[0])
			if !ok {
				t.Fatalf("%s: a pf call whose verb is no literal (%s): this contract cannot check it", site, elems[0])
			}
			cmd := verb
			if len(elems) > 1 {
				if action, ok := migLiteral(elems[1]); ok && !strings.HasPrefix(action, "-") {
					cmd += " " + action
				}
			}
			if _, seen := out[cmd]; !seen {
				out[cmd] = site
			}
		}
	}
	return out
}

// migProbe runs the pf under test as `pf --json <cmd…>` with a private
// HOME and XDG dirs, a daemon socket that does not exist and nothing on
// stdin: no station, no hub, nothing of this machine's. It answers the
// combined output.
func migProbe(t *testing.T, pf, cmd string) string {
	t.Helper()
	home := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, pf, append([]string{"--json"}, strings.Fields(cmd)...)...)
	c.Env = []string{
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + filepath.Join(home, ".config"),
		"XDG_DATA_HOME=" + filepath.Join(home, ".local", "share"),
		"XDG_STATE_HOME=" + filepath.Join(home, ".local", "state"),
		"XDG_CACHE_HOME=" + filepath.Join(home, ".cache"),
		"PF_DAEMON_SOCKET=" + filepath.Join(home, "no-station.sock"),
		"PATH=" + os.Getenv("PATH"),
	}
	c.Dir = home
	out, _ := c.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("pf %s did not answer in 30s: %s", cmd, out)
	}
	return string(out)
}

// TestW286MigrationScriptsCallKnownPfVerbs: each command the migration
// scripts call is dispatched by the pf under test.
func TestW286MigrationScriptsCallKnownPfVerbs(t *testing.T) {
	pf := filepath.Join(v1Bins(t), "pf")
	cmds := migCommands(t)
	// the reading of the scripts holds: the calls the migration rests on are found
	for _, want := range []string{"cell list", "config list", "file create", "remember", "submit", "whoami"} {
		if _, ok := cmds[want]; !ok {
			t.Fatalf("the scripts' pf calls read as %v: %q is missing, so the reading is broken, not the scripts", cmds, want)
		}
	}
	// and so does the refusal this contract looks for
	for _, bogus := range []string{"no-such-verb", "cell no-such-action", "file no-such-action"} {
		if out := migProbe(t, pf, bogus); !migUnknown.MatchString(out) {
			t.Fatalf("pf %s answered %q: the unknown-verb refusal no longer reads %s, so the check below would see nothing", bogus, out, migUnknown)
		}
	}
	names := make([]string, 0, len(cmds))
	for c := range cmds {
		names = append(names, c)
	}
	sort.Strings(names)
	for _, c := range names {
		if out := migProbe(t, pf, c); migUnknown.MatchString(out) {
			t.Errorf("%s calls `pf %s`, which the pf under test does not dispatch: %s", cmds[c], c, strings.TrimSpace(out))
		}
	}
	t.Logf("%d commands checked: %s", len(names), strings.Join(names, ", "))
}
