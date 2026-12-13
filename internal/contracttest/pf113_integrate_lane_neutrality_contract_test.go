package test

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// pf113Banned are the project components and packages the integrate lane and
// the scripts it calls may never name (the Q8 ruling: component names and
// paths; .polyforge/ is the product's own convention directory and the
// product name itself is not a component).
var pf113Banned = []string{"pi-web", "webui"}

// pf113Allowed is one exempt line shape of a file: a line naming a banned
// term may when it matches Line (a regular expression), for Why.
type pf113Allowed struct {
	Line, Why string
}

// pf113Exceptions is the register of lines that may still name a component,
// per file (see the file comment). It is empty today and only shrinks.
var pf113Exceptions = map[string][]pf113Allowed{}

func TestIntegrateLaneNamesNoProjectPackage(t *testing.T) {
	root := v1Root(t)

	// The scanned files: every file under workflows/integrate/, the planner and the audit helper.
	scanned := map[string]bool{}
	err := filepath.WalkDir(filepath.Join(root, "workflows", "integrate"), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		scanned[filepath.ToSlash(rel)] = true
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	scanned["tools/audit-deps"] = true
	scanned["packages/execution/src/tools/plan.ts"] = true
	used := map[string]bool{} // file + "\x00" + pattern → matched a line
	var bad []string
	paths := make([]string, 0, len(scanned))
	for rel := range scanned {
		paths = append(paths, rel)
	}
	sort.Strings(paths)
	for _, rel := range paths {
		raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
	allowed:
		for no, ln := range strings.Split(string(raw), "\n") {
			hit := ""
			for _, term := range pf113Banned {
				if strings.Contains(ln, term) {
					hit = term
					break
				}
			}
			if hit == "" {
				continue
			}
			for _, a := range pf113Exceptions[rel] {
				if regexp.MustCompile(a.Line).MatchString(ln) {
					used[rel+"\x00"+a.Line] = true
					continue allowed
				}
			}
			bad = append(bad, fmt.Sprintf("%s:%d names %q: %s", rel, no+1, hit, strings.TrimSpace(ln)))
		}
	}
	if len(bad) > 0 {
		t.Fatalf("the integrate lane and its scripts must not name a project component:\n%s", strings.Join(bad, "\n"))
	}
	// The register only shrinks: an exception pattern no line matches any
	// more is red, naming the entry to delete.
	for rel, rows := range pf113Exceptions {
		for _, a := range rows {
			if !used[rel+"\x00"+a.Line] {
				t.Errorf("the exception %q of %s matches no line any more - delete it", a.Line, rel)
			}
		}
	}
}
