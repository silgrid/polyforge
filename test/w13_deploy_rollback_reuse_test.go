package test

// w13_deploy_rollback_reuse_test.go: deploy.sh's rollback image for a
// running version without a GHCR image (polyforge#13).
//
// The running container's image is the rollback image that is wanted: it
// is reused (docker tag <image ID> polyforge/aihub:<old>) when its probed
// version equals the running version. An image whose probed version
// differs from the running version is never tagged; with no GHCR image and
// no verifying running image there is no rollback image, and the deploy
// stops before it changes anything (the legacy fallback build from the
// saved old binary left with the v0.2.x layouts in polyforge#300).
//
// carries: .polyforge/deploy.sh

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestW13ReuseRunningImageWhenNoGHCR: a server running
// v0.3.0-candidate.40c886f0 (no GHCR image for that release) deploys v0.3.0
// successfully, reusing the running image.
func TestW13ReuseRunningImageWhenNoGHCR(t *testing.T) {
	const old = "v0.3.0-candidate.40c886f0"
	d := newDeployWorld(t, old)
	d.release(old, false, "", "") // the running version has no GHCR image
	d.release("v0.3.0", true, digNew, digNew)
	out, err := d.run("", "v0.3.0", "--confirm", "v0.3.0")
	if err != nil {
		t.Fatalf("deploy of v0.3.0 over a running %s without a GHCR image failed:\n%v\n%s", old, err, out)
	}
	for _, want := range []string{
		"deployed=v0.3.0 previous=" + old,
		"rollback image: " + old + " has no GHCR image",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	dl := d.logOf("log-docker")
	rid := "sha256:old" + old
	// the reuse key is the running container's image ID ({{.Image}}), never
	// a tag name, and the found image is tagged only after verifying
	if !strings.Contains(dl, "server docker inspect -f {{.Image}} aihub") {
		t.Errorf("the running container's image ID was never read with {{.Image}}\n%s", dl)
	}
	if !strings.Contains(dl, "server docker tag "+rid+" polyforge/aihub:"+old) {
		t.Errorf("the running image must be reused by tagging its ID %s:\n%s", rid, dl)
	}
	if strings.Contains(dl, "server docker build") {
		t.Errorf("no image may be built on the server when the running image verifies:\n%s", dl)
	}
	if !strings.Contains(out, "reused the running container's image "+rid) {
		t.Errorf("output lacks the reuse note naming the image ID\n%s", out)
	}
	// the rollback image IS the running image: same ID, same version
	rb, rerr := os.ReadFile(filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_"+old))
	if rerr != nil || !strings.HasPrefix(string(rb), rid+"\n") {
		t.Errorf("rollback image polyforge/aihub:%s is not the reused running image %s: %q %v", old, rid, rb, rerr)
	}
}

// TestW13ReuseNeedsNoLocalOldTag: when the running image verifies, the
// deployer needs no local tag of the running version.
func TestW13ReuseNeedsNoLocalOldTag(t *testing.T) {
	const old = "v2.2.0"
	d := newDeployWorld(t, old)
	d.release(old, false, "", "") // no GHCR image for the running version
	d.release("v2.3.0", true, digNew, digNew)
	d.git("tag", "-d", old) // the deployer clone never fetched the running version's tag
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("a verified running image is enough for the rollback - the local tag of %s must not be required:\n%s\n%s", old, err, out)
	}
	for _, bad := range []string{"not in the local repo", "git fetch --tags"} {
		if strings.Contains(out, bad) {
			t.Errorf("output still demands the old version's local tag (%q)\n%s", bad, out)
		}
	}
	dl := d.logOf("log-docker")
	if !strings.Contains(dl, "server docker tag sha256:old"+old+" polyforge/aihub:"+old) {
		t.Errorf("the running image must be reused by ID:\n%s", dl)
	}
	if strings.Contains(dl, "server docker build") {
		t.Errorf("nothing may be built when the running image verifies:\n%s", dl)
	}
	if !strings.Contains(out, "deployed=v2.3.0 previous="+old) {
		t.Errorf("output lacks the deployed= summary\n%s", out)
	}
}

// TestW13ExistingRollbackImagePrintsBothIDs: a rollback image that already
// exists on the server while its image ID differs from the running
// container's is kept - both IDs are printed, the existing tag's version is
// still verified per the existing rules - and nothing is built or re-tagged.
func TestW13ExistingRollbackImagePrintsBothIDs(t *testing.T) {
	const old = "v2.2.1"
	const exid = "sha256:alreadyexistingrollbackimageid000000000000000000000"
	d := newDeployWorld(t, old)
	d.release(old, false, "", "") // no GHCR image for the running version
	d.release("v2.3.0", true, digNew, digNew)
	// the server already holds polyforge/aihub:<old>: a DIFFERENT image than
	// the running container's
	wf(t, filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_"+old), exid+"\n"+old+"\n\naihub\n", 0o644)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed:\n%s\n%s", err, out)
	}
	// pin the whole step-2 note: both IDs in one line (r1#4 - the loose
	// per-ID checks would stay green with the note's $runid half dropped)
	if !strings.Contains(out, "its image ID "+exid+" differs from the running container's image ID sha256:old"+old) {
		t.Errorf("the step-2 note must print both image IDs in one line (%s vs sha256:old%s):\n%s", exid, old, out)
	}
	// the existing tag still wins and is verified per the existing rules
	dl := d.logOf("log-docker")
	if !strings.Contains(dl, "server docker run --rm --entrypoint /aihub polyforge/aihub:"+old+" -version") {
		t.Errorf("the existing rollback image's version must still be verified:\n%s", dl)
	}
	for _, bad := range []string{"server docker build", "server docker tag sha256:"} {
		if strings.Contains(dl, bad) {
			t.Errorf("an existing rollback image is kept as is - the running image's ID must never be tagged (%q):\n%s", bad, dl)
		}
	}
	if !strings.Contains(out, "deployed=v2.3.0 previous="+old) {
		t.Errorf("output lacks the deployed= summary\n%s", out)
	}
}

// TestW13MismatchedRunningImageIsNeverTagged: an image whose probed version
// is not the running version is never tagged as the rollback image - with
// no GHCR image either, there is no rollback image: step 0 refuses and
// nothing on the server changes.
func TestW13MismatchedRunningImageIsNeverTagged(t *testing.T) {
	const old = "v0.3.0-candidate.40c886f0"
	d := newDeployWorld(t, old)
	d.release(old, false, "", "")
	d.release("v0.3.0", true, digNew, digNew)
	d.env = append(d.env, "FAKE_RUNIMG_VER=v9.9.9") // the image by ID answers v9.9.9
	out, err := d.run("", "v0.3.0", "--confirm", "v0.3.0")
	if exitCode(err) != 1 {
		t.Fatalf("a running image that does not verify, with no GHCR image, must refuse (exit 1), got %v\n%s", err, out)
	}
	for _, want := range []string{"FAILED at step 0", "no rollback image for " + old, "does not verify as " + old} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	dl := d.logOf("log-docker")
	for _, bad := range []string{"server docker tag sha256:", "docker build"} {
		if strings.Contains(dl, bad) {
			t.Errorf("nothing may be tagged or built (%q):\n%s", bad, dl)
		}
	}
	d.assertNothingMutated(old)
}
