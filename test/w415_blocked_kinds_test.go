package test

// w415_blocked_kinds_test.go (PR #860 code review): Pi Web's item
// panel labels a blocked work item by its kind and offers 继续 for every kind
// (every daemon block is a non-terminal state `pf resume` releases). This test
// holds pi-web's KNOWN_BLOCKED_KINDS (pi-web/lib/polyforge-decisions-pure.ts)
// equal to the kinds the daemon's watch snapshot can carry — the literals
// `watchBlocked` (packages/pf-station/src/watch/watchsnap.ts; the Go
// daemon's watchsnap.go until polyforge#286 dev.29) assigns, and the
// driver's `BlockerKind*` constants (packages/pf-engine/src) it names — so
// a kind added on the station side fails here until the panel knows it.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// sameSet fails when two name sets differ, naming both sides (it moved here
// from the deleted w413 discussion-liveness pin, workflow contract v2
// change 14).
func sameSet(t *testing.T, what string, got, want map[string]bool) {
	t.Helper()
	var g, w []string
	for k := range got {
		g = append(g, k)
	}
	for k := range want {
		w = append(w, k)
	}
	sort.Strings(g)
	sort.Strings(w)
	if strings.Join(g, ",") != strings.Join(w, ",") {
		t.Fatalf("%s: pi-web has %v, the daemon has %v", what, g, w)
	}
}

func TestW415BlockedKindsMatchTheDaemon(t *testing.T) {
	root := e2e344Root(t)
	const snapFile = "packages/pf-station/src/watch/watchsnap.ts"
	snap := e2e344Read(t, root, snapFile)
	body := regexp.MustCompile(`(?s)export function watchBlocked\(.*?\n\}`).FindString(snap)
	if body == "" {
		t.Fatal("watchBlocked not found in " + snapFile)
	}

	// The driver's BlockerKind* constants, by name (the engine's sources).
	constants := map[string]string{}
	constPattern := regexp.MustCompile(`\bexport const (BlockerKind\w+)\s*=\s*'([^']+)'`)
	err := filepath.WalkDir(filepath.Join(root, "packages", "pf-engine", "src"), func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".ts") || strings.HasSuffix(p, ".test.ts") {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		for _, m := range constPattern.FindAllStringSubmatch(e2e344Read(t, root, rel), -1) {
			constants[m[1]] = m[2]
		}
		return nil
	})
	if err != nil {
		t.Fatalf("read the engine: %v", err)
	}
	if len(constants) == 0 {
		t.Fatal("no driver BlockerKind* constant found — the pattern no longer matches")
	}

	// Every kind watchBlocked can assign: `kind: 'x'` literals and every
	// BlockerKind* it names.
	daemon := map[string]bool{}
	for _, m := range regexp.MustCompile(`\bkind:\s*'([^']+)'`).FindAllStringSubmatch(body, -1) {
		daemon[m[1]] = true
	}
	for _, m := range regexp.MustCompile(`\bkind:\s*(BlockerKind\w+)`).FindAllStringSubmatch(body, -1) {
		value, ok := constants[m[1]]
		if !ok {
			t.Fatalf("watchBlocked names %s, which the engine does not define as a string constant", m[1])
		}
		daemon[value] = true
	}
	if len(daemon) < 3 {
		t.Fatalf("watchBlocked parse found only %v — the pattern no longer matches", daemon)
	}

	source := e2e344Read(t, root, "pi-web/lib/polyforge-decisions-pure.ts")
	block := regexp.MustCompile(`(?s)KNOWN_BLOCKED_KINDS: readonly string\[\] = \[(.*?)\];`).FindStringSubmatch(source)
	if block == nil {
		t.Fatal("KNOWN_BLOCKED_KINDS not found in pi-web/lib/polyforge-decisions-pure.ts")
	}
	piWeb := map[string]bool{}
	for _, m := range regexp.MustCompile(`"([^"]+)"`).FindAllStringSubmatch(block[1], -1) {
		piWeb[m[1]] = true
	}
	sameSet(t, "KNOWN_BLOCKED_KINDS vs the kinds watchBlocked assigns", piWeb, daemon)
}
