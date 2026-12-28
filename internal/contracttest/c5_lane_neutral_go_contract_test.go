package test

// integrate is a lane like any other, so the code that runs lanes and stores work items
// names it nowhere, comments included: a comment naming it is the first step back to
// special-casing it. Test files and testdata are not scanned.
//
// A pattern of c5IntegratAllowed no line matches any more is red too, so the list only
// shrinks.

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

var c5IntegratRoots = []string{
	"apps/station/src",
	"packages/session/src",
	"packages/execution/src",
	"packages/contract/src/contract/releasegate.ts",
	"apps/pf/src",
	"packages/workflow/src",
	"packages/settings/src",
	"packages/workspace/src",
	"packages/kernel/src",
	"internal/common",
	"internal/aihub",
}

// c5Allowed exempts a file's lines that match Line, for Why.
type c5Allowed struct {
	Line, Why string
}

var c5IntegratAllowed = map[string][]c5Allowed{
	"packages/execution/src/step/keyedfile.ts": {
		{`'integration-ticket-key: '`, "fileKeyed's ticket-key line: it is a data format already written into the content of existing tickets, and renaming it would make the next batch re-file duplicate fix tickets"},
	},
	"packages/contract/src/contract/releasegate.ts": {
		{`export const BatchAttr = 'integration_batch'`, "the hub attrs key a batch's record lives under: the release gate reads the record by its data-format name (written by the batch lane's close), never by the lane"},
		{`export const LandingRecordAttr = 'integration'`, "the hub attrs key a ticket's landing record lives under (written by the merge step's wrap-attrs): the release gate reads it by its data-format name to know the ticket landed"},
	},
}

var c5Integrat = regexp.MustCompile(`(?i)integrat`)

func TestProductionCodeDoesNotSelectTheBatchLane(t *testing.T) {
	root := v1Root(t)
	used := map[string]bool{} // file + "\x00" + pattern → matched a line
	var bad []string
	for _, r := range c5IntegratRoots {
		scanned := 0
		err := filepath.WalkDir(filepath.Join(root, r), func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				if d.Name() == "testdata" {
					return filepath.SkipDir
				}
				return nil
			}
			if !(strings.HasSuffix(path, ".go") || strings.HasSuffix(path, ".ts")) || strings.HasSuffix(path, "_test.go") || strings.HasSuffix(path, ".test.ts") {
				return nil
			}
			scanned++
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(root, path)
			rel = filepath.ToSlash(rel)
			for n, line := range strings.Split(string(raw), "\n") {
				if !c5Integrat.MatchString(line) {
					continue
				}
				ok := false
				for _, a := range c5IntegratAllowed[rel] {
					if regexp.MustCompile(a.Line).MatchString(line) {
						used[rel+"\x00"+a.Line], ok = true, true
					}
				}
				if !ok {
					bad = append(bad, rel+":"+strconv.Itoa(n+1))
				}
			}
			return nil
		})
		if err != nil || scanned == 0 {
			t.Fatalf("the scanned tree %s: %d source files, %v", r, scanned, err)
		}
	}
	var stale []string
	for f, as := range c5IntegratAllowed {
		for _, a := range as {
			if !used[f+"\x00"+a.Line] {
				stale = append(stale, f+" `"+a.Line+"`")
			}
		}
	}
	sort.Strings(bad)
	sort.Strings(stale)
	if len(bad) > 0 {
		t.Errorf("the integrate lane is named in code that runs every lane (\"integrat\", any case, comments included) — name the lane's concept generically, or move it into the lane: %s", strings.Join(bad, ", "))
	}
	if len(stale) > 0 {
		t.Errorf("these exempt lines match no line any more — delete their c5IntegratAllowed entries: %s", strings.Join(stale, ", "))
	}
}
