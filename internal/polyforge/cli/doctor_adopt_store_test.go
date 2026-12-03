package cli

// doctor_adopt_store_test.go: the "capsule retention" row covers the
// stores `pf submit --adopt-capsule` stages (<cell data dir>/adopt/<wi>.git)
// like the work items' external git dirs: a store whose registration
// ticket was canceled before any claim took it is reclaimable past the
// retention and --prune-capsules removes it; a queued ticket's store and
// one a daemon job names are kept; the staging residue is not scanned.

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDoctorPrunesTheAdoptStoreOfACanceledTicket(t *testing.T) {
	f := newGitDirsFixture(t, true)
	adopt := filepath.Join(f.env["POLYFORGE_DATA_DIR"], "cells", "default", "adopt")
	canceled := filepath.Join(adopt, "wi_gone.git")   // canceled, no daemon job
	queued := filepath.Join(adopt, "wi_queued.git")   // still a registration ticket
	held := filepath.Join(adopt, "wi_job.git")        // a daemon job names it
	staging := filepath.Join(adopt, ".staging-crash") // a staging a crash cut
	old := time.Now().Add(-30 * 24 * time.Hour)
	for _, d := range []string{canceled, queued, held, staging} {
		touch(t, filepath.Join(d, "objects", "blob"), old)
	}
	filepath.WalkDir(adopt, func(p string, _ fs.DirEntry, _ error) error {
		os.Chtimes(p, old, old)
		return nil
	})

	_, _, doc := doctorStatus(t, f.env, "--json", "doctor")
	st, detail := doctorFind(t, doc, docChCapsuleRetention)
	// the fixture's own entries: reclaimable 1, retired 2, retained 4,
	// unknown 1 — the canceled ticket's store adds one reclaimable, the
	// queued and the held ones two retained
	for _, want := range []string{"reclaimable 2 (", "retired 2 (", "retained 6, ", "unknown 1 ", "adopt"} {
		if !strings.Contains(detail, want) {
			t.Fatalf("status %s, detail lacks %q: %s", st, want, detail)
		}
	}
	assertExist(t, true, canceled, queued, held, staging)

	_, _, doc = doctorStatus(t, f.env, "--json", "doctor", "--prune-capsules")
	st, detail = doctorFind(t, doc, docChCapsuleRetention)
	if !strings.Contains(detail, "pruned 3: ") || !strings.Contains(detail, canceled) {
		t.Fatalf("status %s (%s), want the canceled ticket's store among the 3 pruned", st, detail)
	}
	assertExist(t, false, canceled)
	assertExist(t, true, queued, held, staging)
}
