// carries: .polyforge/release.sh, test/w341_release_pr_association_repro_test.go

package test

// GitHub's commits/<sha>/pulls returns [] for some merge commits although the commit is a PR's merge_commit_sha.
// The fixture models that gap for a merge commit and for a one-parent squash commit.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// flaky: commits/<sha>/pulls returns [] for this merge commit.
type w341PR struct {
	number      int
	mergeCommit string
	flaky       bool
}

// The reliable reads (the pull list, `gh pr list`) answer from the same truth as the flaky one, so a script that
// does not rely on the flaky endpoint still finds the PR.
func w341FakeGitHub(t *testing.T, w *relWorld, prs []w341PR) {
	t.Helper()

	original, err := os.ReadFile(filepath.Join(w.bin, "gh"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(w.fakeRel, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(w.fakeRel, "gh.base"), original, 0o755); err != nil {
		t.Fatal(err)
	}

	var rest, list, flaky strings.Builder
	rest.WriteString("[")
	list.WriteString("[")
	for i, pr := range prs {
		if i > 0 {
			rest.WriteString(",")
			list.WriteString(",")
		}
		fmt.Fprintf(&rest,
			`{"number":%d,"state":"closed","merged_at":"2026-11-04T10:57:42Z","merge_commit_sha":%q,"title":"PR %d"}`,
			pr.number, pr.mergeCommit, pr.number)
		fmt.Fprintf(&list,
			`{"number":%d,"title":"PR %d","state":"MERGED","mergedAt":"2026-11-04T10:57:42Z","mergeCommit":{"oid":%q}}`,
			pr.number, pr.number, pr.mergeCommit)
		if pr.flaky {
			fmt.Fprintf(&flaky, "%s\n", pr.mergeCommit)
		}
	}
	rest.WriteString("]")
	list.WriteString("]")
	relWrite(t, filepath.Join(w.fakeRel, "w341-prs.json"), rest.String()+"\n", 0o644)
	relWrite(t, filepath.Join(w.fakeRel, "w341-pr-list.json"), list.String()+"\n", 0o644)
	relWrite(t, filepath.Join(w.fakeRel, "w341-flaky"), flaky.String(), 0o644)

	relWrite(t, filepath.Join(w.bin, "gh"), `#!/bin/sh
# w341 fake gh: GitHub's PR truth, with the flaky commits/<sha>/pulls gap.
jqexpr=
prev=
for a in "$@"; do
  if [ "$prev" = "--jq" ] || [ "$prev" = "-q" ]; then jqexpr=$a; fi
  case "$a" in
    --jq=*) jqexpr=${a#--jq=} ;;
    -q=*) jqexpr=${a#-q=} ;;
  esac
  prev=$a
done
w341_filter() {
  if [ -n "$jqexpr" ]; then jq -r "$jqexpr"; else cat; fi
}
if [ "$1" = "api" ]; then
  url=$2
  case "$url" in
    */commits/*/pulls)
      sha=${url##*/commits/}
      sha=${sha%%/*}
      if grep -qx "$sha" "$FAKE_GH/w341-flaky" 2>/dev/null; then
        body='[]'
      elif grep -qx "$sha" "$FAKE_GH/pr-merges" 2>/dev/null; then
        body=$(printf '[{"number":7,"state":"closed","merged_at":"2026-11-04T10:57:42Z","merge_commit_sha":"%s"}]' "$sha")
      else
        body='[]'
      fi
      printf '%s\n' "$body" | w341_filter
      exit 0 ;;
    */pulls*)
      cat "$FAKE_GH/w341-prs.json" | w341_filter
      exit 0 ;;
  esac
elif [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  cat "$FAKE_GH/w341-pr-list.json" | w341_filter
  exit 0
fi
exec "$FAKE_GH/gh.base" "$@"
`, 0o755)
}

func TestReleasePROnlyReliableAssociation(t *testing.T) {
	const (
		floor    = "v1.2.0"
		released = "v1.2.1"
	)

	cases := []struct {
		name  string
		setup func(w *relWorld) string // returns the flaky PR-associated commit
	}{
		{
			name: "merge commit missing from commits/<sha>/pulls",
			setup: func(w *relWorld) string {
				return w.mergeOnMain("w341-merge", "merge\n", "Merge pull request #797 from w341", false)
			},
		},
		{
			name: "squash commit missing from commits/<sha>/pulls",
			setup: func(w *relWorld) string {
				return w.commitOnMain("w341-squash", "squashed PR #798")
			},
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, []string{floor}, nil)
			// newRelWorld already lands one change through a merged PR.
			known := relGit(t, w.work, "rev-parse", "HEAD")
			flaky := c.setup(w)
			w341FakeGitHub(t, w, []w341PR{
				{number: 7, mergeCommit: known},
				{number: 797, mergeCommit: flaky, flaky: true},
			})

			out, err := w.runPinned(nil)
			if err != nil {
				t.Fatalf("release must pass when %s is the merge_commit_sha of a merged PR; the commits/<sha>/pulls endpoint is unreliable for it: %v\n%s",
					flaky, err, out)
			}
			if !strings.Contains(out, "version="+released) {
				t.Fatalf("release did not publish %s:\n%s", released, out)
			}
			if strings.Contains(out, "without a merged PR") {
				t.Fatalf("the gate still reports no merged PR for %s:\n%s", flaky, out)
			}
			if got := w.originTags(); !strings.Contains(got, released) {
				t.Fatalf("origin tags = %q: want %s", got, released)
			}
		})
	}
}
