package test

// release_lane_noask_contract_test.go: the release lane asks nobody while it
// runs, and what stops it splits on the version's claim — before it (nothing
// published) a step hands off `blocked` and the same work item resumes; after
// it a step hands off `fail`. A deploy refused before touching production is
// a `blocked` too.

import (
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

func TestReleaseLaneAsksNobody(t *testing.T) {
	root := v1Root(t)
	var files []string
	err := filepath.WalkDir(filepath.Join(root, "workflows", "release"), func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			rel, _ := filepath.Rel(root, p)
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil || len(files) < 4 {
		t.Fatalf("the release lane's files: %v, %v", files, err)
	}
	for _, f := range files {
		text := w68Flat(t, f)
		for _, banned := range []string{"pf step ask", "--per-owner", "the owner's word", "`cancel`"} {
			if strings.Contains(text, banned) {
				t.Errorf("%s: the release lane asks nobody and takes no owner reply, yet it says %q", f, banned)
			}
		}
	}
}

func TestReleaseLaneParksBeforeTheClaimAndFailsAfter(t *testing.T) {
	rel := w68Flat(t, "workflows/release/steps/release.md")
	for _, want := range []string{
		"**Before the version is claimed** (its tag on the owner pin), anything that stops you",
		"is a `blocked` hand-off: nothing was published",
		"**After the claim**, a failure is a `fail` hand-off",
		"A nonzero exit is a `blocked` hand-off with a `--reason` that begins with `PF-RELEASE-PREFLIGHT`",
		"Decision `fresh` — the owner pin still carries no release tag, the procedure stopped before its claim and published nothing: hand off `blocked`",
		"Decision `resume` — the version is claimed: hand off `fail`",
		"an entry marked 【照发】 that names the document and the line",
		"Any other mismatch stops the release before the claim: hand off `blocked`",
	} {
		if !strings.Contains(rel, want) {
			t.Errorf("release.md must state %q", want)
		}
	}
	dep := w68Flat(t, "workflows/release/steps/deploy.md")
	for _, want := range []string{
		"the procedure refused before changing anything — production `not_changed`",
		"hand off `blocked`, naming what it refused on",
		"Any other nonzero exit: hand off `fail`",
	} {
		if !strings.Contains(dep, want) {
			t.Errorf("deploy.md must state %q", want)
		}
	}
}
