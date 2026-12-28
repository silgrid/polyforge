// carries: .polyforge/release.sh, test/w520_release_contract_check_test.go

package test

// LANE_FORMAT moves only on an incompatible change, by one and at most once per release; such a change is registered
// in packages/contract/lane-pending.md when it merges. A previous release without lane.ts, or without a LANE_FORMAT
// line in it, makes this the first release with a contract.

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func w520Land(w *relWorld, topic, msg string, files map[string]string) {
	w.t.Helper()
	relGit(w.t, w.work, "checkout", "-q", "-b", topic)
	for p, body := range files {
		relWrite(w.t, filepath.Join(w.work, filepath.FromSlash(p)), body, 0o644)
	}
	relGit(w.t, w.work, "add", "-A")
	relGit(w.t, w.work, "commit", "-q", "-m", msg)
	relGit(w.t, w.work, "checkout", "-q", "main")
	relGit(w.t, w.work, "merge", "-q", "--no-ff", "-m", "Merge pull request from "+topic, topic)
	relGit(w.t, w.work, "branch", "-q", "-D", topic)
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	w.recordPR(relGit(w.t, w.work, "rev-parse", "HEAD"))
}

const w520Pending = relContractPendingEmpty + "\n## lane key `retired` removed\n\n" +
	"User lanes drop the key; work items in flight that use it are drained.\n"

func w520Register(w *relWorld) {
	w520Land(w, "topic-register", "register an incompatible contract change",
		map[string]string{relContractPending: w520Pending})
}

func w520Refused(t *testing.T, w *relWorld, out string, err error, wants ...string) {
	t.Helper()
	w520RefusedNaming(t, w, out, err, append(wants, "lane-pending.md")...)
}

func w520RefusedNaming(t *testing.T, w *relWorld, out string, err error, wants ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected the contract check to refuse the release\n%s", out)
	}
	for _, want := range append(wants, "nothing built or published") {
		if !strings.Contains(out, want) {
			t.Errorf("refusal lacks %q\n%s", want, out)
		}
	}
	if calls := w.calls(); len(calls) != 0 {
		t.Fatalf("work happened despite the refusal: %v", calls)
	}
	if got := w.originTags(); strings.Contains(got, "v1.2.1") {
		t.Fatalf("tag cut despite the refusal: %q", got)
	}
}

// Re-cuts the world's only release on a commit with prevContract at lane.ts ("" removes the file), then restores the
// contract at version head with the pending list, so HEAD is one PR past the release.
func w520PrevWithout(w *relWorld, prevContract string, head int, pending string) {
	w.t.Helper()
	relGit(w.t, w.work, "checkout", "-q", "-b", "topic-old")
	if prevContract == "" {
		relGit(w.t, w.work, "rm", "-q", relLaneFormat)
	} else {
		relWrite(w.t, filepath.Join(w.work, filepath.FromSlash(relLaneFormat)), prevContract, 0o644)
	}
	relGit(w.t, w.work, "add", "-A")
	relGit(w.t, w.work, "commit", "-q", "-m", "the tree before the workflow contract")
	relGit(w.t, w.work, "checkout", "-q", "main")
	relGit(w.t, w.work, "merge", "-q", "--no-ff", "-m", "Merge pull request from topic-old", "topic-old")
	relGit(w.t, w.work, "branch", "-q", "-D", "topic-old")
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	w.recordPR(relGit(w.t, w.work, "rev-parse", "HEAD"))
	relGit(w.t, w.work, "tag", "-a", "-m", "v1.2.0", "v1.2.0")
	relGit(w.t, w.work, "push", "-q", "origin", "v1.2.0")
	w520Land(w, "topic-contract", "the workflow contract", map[string]string{
		relLaneFormat:      relLaneFormatAt(head),
		relContractPending: pending,
	})
}

func w520Released(t *testing.T, w *relWorld, out string, err error, want string) {
	t.Helper()
	if err != nil {
		t.Fatalf("release failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, want) {
		t.Errorf("release output lacks the contract line %q\n%s", want, out)
	}
	if !strings.Contains(out, "version=v1.2.1") {
		t.Errorf("release did not publish v1.2.1\n%s", out)
	}
	if got := w.originTags(); !strings.Contains(got, "v1.2.1") {
		t.Fatalf("origin tags = %q: want v1.2.1", got)
	}
}

func TestReleaseContractCheck(t *testing.T) {
	t.Run("registered change without a bump refuses with the way out", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		w520Register(w)
		out, err := w.runPinned(nil)
		w520Refused(t, w, out, err,
			"1 incompatible", "LANE_FORMAT", "still 1", "to 2", "docs/upgrade.md", "empt")
	})

	t.Run("empty list needs no bump and releases", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		w.landPR("unrelated", "an unrelated change")
		out, err := w.runPinned(nil)
		w520Released(t, w, out, err, "release: contract: 1 (previous release 1), no incompatible change registered")
	})

	t.Run("bump with the list emptied releases", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		w520Register(w)
		w520Land(w, "topic-bump", "bump the contract version, empty the list", map[string]string{
			relLaneFormat:      relLaneFormatAt(2),
			relContractPending: relContractPendingEmpty,
		})
		out, err := w.runPinned(nil)
		w520Released(t, w, out, err, "release: contract: 2 (previous release 1), no incompatible change registered")
	})

	t.Run("bump with the list not emptied refuses", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		w520Register(w)
		w520Land(w, "topic-bump", "bump the contract version only", map[string]string{
			relLaneFormat: relLaneFormatAt(2),
		})
		out, err := w.runPinned(nil)
		w520Refused(t, w, out, err, "LANE_FORMAT", "2", "still holds 1", "empty")
	})

	t.Run("a bump by two refuses", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		w520Register(w)
		w520Land(w, "topic-bump", "bump the contract version twice", map[string]string{
			relLaneFormat:      relLaneFormatAt(3),
			relContractPending: relContractPendingEmpty,
		})
		out, err := w.runPinned(nil)
		w520Refused(t, w, out, err, "LANE_FORMAT", "3", "at most once")
	})

	const first = "release: contract: 1 (the first release with a workflow contract; the previous release v1.2.0 has none), no incompatible change registered"

	t.Run("previous release without lane.ts: contract 1 releases", func(t *testing.T) {
		w := newRelWorld(t, nil, nil)
		w520PrevWithout(w, "", 1, relContractPendingEmpty)
		out, err := w.runPinned(nil)
		w520Released(t, w, out, err, first)
	})

	t.Run("previous release whose lane.ts has no LANE_FORMAT line: contract 1 releases", func(t *testing.T) {
		w := newRelWorld(t, nil, nil)
		w520PrevWithout(w, "export {};\n", 1, relContractPendingEmpty)
		out, err := w.runPinned(nil)
		w520Released(t, w, out, err, first)
	})

	t.Run("previous release without a contract: any other version refuses", func(t *testing.T) {
		for _, v := range []int{2, 5} {
			w := newRelWorld(t, nil, nil)
			w520PrevWithout(w, "", v, relContractPendingEmpty)
			out, err := w.runPinned(nil)
			w520RefusedNaming(t, w, out, err, "v1.2.0 carries no workflow contract", "first release with one", "starts at contract 1",
				fmt.Sprintf("LANE_FORMAT is %d", v), "set it to 1")
		}
	})

	t.Run("previous release without a contract: a registered entry refuses", func(t *testing.T) {
		w := newRelWorld(t, nil, nil)
		w520PrevWithout(w, "", 1, w520Pending)
		out, err := w.runPinned(nil)
		w520Refused(t, w, out, err, "first release with a workflow contract", "nothing pending", "holds 1 entry", "empty the list")
	})

	t.Run("a previous lane.ts whose LANE_FORMAT cannot be read still refuses", func(t *testing.T) {
		w := newRelWorld(t, nil, nil)
		w520PrevWithout(w, "export const LANE_FORMAT = 1;\nexport const LANE_FORMAT = 2;\n", 1, relContractPendingEmpty)
		out, err := w.runPinned(nil)
		w520RefusedNaming(t, w, out, err, "cannot read LANE_FORMAT of the previous release v1.2.0")
	})
}
