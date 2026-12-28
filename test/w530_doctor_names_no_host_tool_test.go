// carries: .polyforge/verify-scope.conf, apps/pf/src/verbs/doctor/*, packages/host/src/verbs/doctor/*

package test

// Every host tool a repository needs comes from its own host_requires= declaration; the doctor only probes what the
// scope engine lists. Comments count too: one that names a tool is the first step back to special-casing it.
//
// The words come from this tree's conf, so a later declaration is covered without editing this file. A name that is
// also a common word would hit ordinary identifiers: name that prerequisite differently in the conf, there is no
// exemption list here.

import (
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

func w530Hits(name, src string, words []string) []string {
	var hits []string
	for n, line := range strings.Split(src, "\n") {
		low := strings.ToLower(line)
		for _, w := range words {
			if strings.Contains(low, strings.ToLower(w)) {
				hits = append(hits, name+":"+strconv.Itoa(n+1))
				break
			}
		}
	}
	return hits
}

func w530DeclaredNames(t *testing.T) []string {
	t.Helper()
	var names []string
	for _, v := range declared(t, "host_requires") {
		parts := strings.SplitN(v, "|", 3)
		if len(parts) != 3 || parts[0] == "" {
			t.Fatalf("host requirement: %q", v)
		}
		names = append(names, parts[0])
	}
	return names
}

func TestDoctorCodeNamesNoDeclaredHostTool(t *testing.T) {
	words := w530DeclaredNames(t)
	if len(words) == 0 {
		t.Fatalf("the engine reports no host_requires for this repository: .polyforge/verify-scope.conf must declare its host prerequisites (`host_requires=<name>|<probe>|<hint>`), and an empty word list would let this check pass by scanning for nothing")
	}
	t.Logf("declared host prerequisites: %q", words)

	// The control: the matcher reports a mixed-case mention.
	var synth []string
	for _, w := range words {
		mixed := []rune(strings.ToLower(w))
		for i := range mixed {
			if i%2 == 0 {
				mixed[i] = []rune(strings.ToUpper(string(mixed[i])))[0]
			}
		}
		synth = append(synth, "package demo", "", "// probes "+string(mixed)+" on the host", "var x = 1")
	}
	if got := w530Hits("synthetic.go", strings.Join(synth, "\n"), words); len(got) != len(words) {
		t.Fatalf("the matcher misses a mixed-case mention in a synthetic source (hits %q for %d words): the scan below proves nothing", got, len(words))
	}

	root := w25e2eRoot(t)
	seen := map[string]bool{}
	scanned := 0
	var bad []string
	scan := func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".ts") || strings.HasSuffix(path, ".test.ts") {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		scanned++
		seen[filepath.Base(path)] = true
		bad = append(bad, w530Hits(rel, string(raw), words)...)
		return nil
	}
	for _, tree := range []string{"apps/pf/src/verbs/doctor", "packages/host/src/verbs/doctor"} {
		before := scanned
		if err := filepath.WalkDir(filepath.Join(root, tree), scan); err != nil {
			t.Fatalf("scan %s: %v", tree, err)
		}
		if scanned == before {
			t.Fatalf("scan %s read no source file", tree)
		}
	}
	for _, must := range []string{"hostrequires.ts", "verb.ts"} {
		if !seen[must] {
			t.Fatalf("scan did not read %s (read %d files): the check no longer covers the doctor", must, scanned)
		}
	}
	t.Logf("scanned %d doctor source files", scanned)
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Errorf("the doctor's code names a host prerequisite a repository declares (%q, any case, comments included) — the doctor names none of its own; it probes what the scope engine lists: %s", words, strings.Join(bad, ", "))
	}
}
