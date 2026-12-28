package test

// Without a GHCR image, the running container's own image becomes the rollback image once its probed version
// matches. Nothing is rebuilt from a saved binary: with no such image the deploy stops before any change.
//
// carries: .polyforge/deploy.sh

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReuseRunningImageWhenNoGHCR(t *testing.T) {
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
	// The image is found by ID, never by a tag name, and tagged only once its version is verified.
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
	rb, rerr := os.ReadFile(filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_"+old))
	if rerr != nil || !strings.HasPrefix(string(rb), rid+"\n") {
		t.Errorf("rollback image polyforge/aihub:%s is not the reused running image %s: %q %v", old, rid, rb, rerr)
	}
}

func TestReuseNeedsNoLocalOldTag(t *testing.T) {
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

// The existing image is kept and its version still verified; nothing is built or re-tagged.
func TestExistingRollbackImagePrintsBothIDs(t *testing.T) {
	const old = "v2.2.1"
	const exid = "sha256:alreadyexistingrollbackimageid000000000000000000000"
	d := newDeployWorld(t, old)
	d.release(old, false, "", "") // no GHCR image for the running version
	d.release("v2.3.0", true, digNew, digNew)
	wf(t, filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_"+old), exid+"\n"+old+"\n\naihub\n", 0o644)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed:\n%s\n%s", err, out)
	}
	// Both IDs in one line: per-ID checks would stay green with half of the note gone.
	if !strings.Contains(out, "its image ID "+exid+" differs from the running container's image ID sha256:old"+old) {
		t.Errorf("the step-2 note must print both image IDs in one line (%s vs sha256:old%s):\n%s", exid, old, out)
	}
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

// With no GHCR image either, step 0 refuses and nothing on the server changes.
func TestMismatchedRunningImageIsNeverTagged(t *testing.T) {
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
