package test

// carries: docs/upgrade.md, docs/upgrade.d/*, test/w254_docs_set_acceptance_test.go, test/pf123_upgrade_section_version_test.go

// Sections appended to docs/upgrade.md after the latest tag share one heading version, the tag's next patch. The tag and the bytes
// it carries are read from git at run time, so the check does not go stale after a release. A clone without tags and a tag
// without the file fail instead of skipping.

import (
	"bytes"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/docfrag"
)

// pf123WantNextVersion overrides that version for the whole batch when a ticket names its release version; reset it to "" once the
// v0.3.0 tag is cut.
// to "" once the v0.3.0 tag is cut.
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

	// The tagged bytes are the released prefix and never rewritten; an unreleased section may be corrected in place.
	tagged := pf123Git(t, root, "show", latest+":docs/upgrade.md")
	// A fragment's heading is judged as an appended one is.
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
