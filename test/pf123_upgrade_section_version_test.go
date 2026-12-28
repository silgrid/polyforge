package test

// carries: docs/upgrade.md, docs/upgrade.d/*, test/w254_docs_set_acceptance_test.go, test/pf123_upgrade_section_version_test.go

import (
	"bytes"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/docfrag"
)

const pf123WantNextVersion = "v0.3.0"

var pf123TagRe = regexp.MustCompile(`^v([0-9]+)\.([0-9]+)\.([0-9]+)$`)

var pf123HeadingRe = regexp.MustCompile(`^## v([0-9]+)\.([0-9]+)\.([0-9]+)\b`)

func pf123Git(t *testing.T, root string, args ...string) string {
	t.Helper()
	var out, errb bytes.Buffer
	cmd := exec.Command("git", append([]string{"-C", root}, args...)...)
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		t.Fatalf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return out.String()
}

func pf123Less(a, b [3]int) bool {
	for i := 0; i < 3; i++ {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

func TestUpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion(t *testing.T) {
	root := e2e344Root(t)

	var latest string
	var latestV [3]int
	for _, line := range strings.Split(pf123Git(t, root, "tag"), "\n") {
		line = strings.TrimSpace(line)
		m := pf123TagRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		var v [3]int
		for i := 0; i < 3; i++ {
			fmt.Sscanf(m[i+1], "%d", &v[i])
		}
		if latest == "" || pf123Less(latestV, v) {
			latest, latestV = line, v
		}
	}
	if latest == "" {
		t.Fatal("the repository carries no vX.Y.Z tag — the released prefix of docs/upgrade.md cannot be known; a clone without tags fails loudly and never silently skips (polyforge#123, settled Q2)")
	}

	tagged := pf123Git(t, root, "show", latest+":docs/upgrade.md")
	assembled, err := docfrag.Compose(root, "docs/upgrade.md")
	if err != nil {
		t.Fatal(err)
	}
	current := string(assembled)
	if !strings.HasPrefix(current, tagged) {
		t.Fatalf("docs/upgrade.md no longer starts with the bytes %s carries — a released section was rewritten (append-only: an unreleased section may be corrected in place, a released byte never)", latest)
	}
	if !strings.HasSuffix(tagged, "\n") {
		t.Fatalf("the docs/upgrade.md bytes of %s end mid-line — the appended sections cannot be told apart from the released prefix", latest)
	}

	want := pf123WantNextVersion
	if want == "" {
		want = fmt.Sprintf("v%d.%d.%d", latestV[0], latestV[1], latestV[2]+1)
	}

	prefix := len(tagged)
	off, lineNo, seen := 0, 0, 0
	for _, line := range strings.Split(current, "\n") {
		lineNo++
		at := off
		off += len(line) + 1
		if at < prefix {
			continue
		}
		if !strings.HasPrefix(line, "## ") {
			continue
		}
		seen++
		m := pf123HeadingRe.FindStringSubmatch(line)
		if m == nil {
			t.Errorf("docs/upgrade.md:%d: an appended section heading carries no vX.Y.Z version — a section appended after %s must head with the tag's next patch (%s): %q", lineNo, latest, want, line)
			continue
		}
		if got := "v" + m[1] + "." + m[2] + "." + m[3]; got != want {
			t.Errorf("docs/upgrade.md:%d: an appended section heads with %s, but every section appended after %s must share one version, its next patch (%s): %q", lineNo, got, latest, want, line)
		}
	}
	if seen == 0 {
		t.Logf("no section appended after %s yet — nothing to check", latest)
	}
}
