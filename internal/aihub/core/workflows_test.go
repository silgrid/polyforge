package core

// workflows_test.go — the registry archive's one format on both sides
// (polyforge#286 dev.31): the vector packages/pf-core/test/
// aihub-registry-client.test.ts encodes is the bytes this parser reads,
// with the same content hash.

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestWorkflowArchiveSharedVector(t *testing.T) {
	archive := []byte("14:steps/build.md\x008:# build\n13:workflow.yaml\x0012:contract: 1\n")
	if got := WorkflowArchiveHash(archive); got != "sha256:c46d2df01a4d1a79732ddc7023319f9934c767c6b2ab90693e39227f8940a44f" {
		t.Fatalf("hash %s", got)
	}
	files, size, err := ParseWorkflowArchive(archive)
	if err != nil {
		t.Fatal(err)
	}
	if size != 20 || len(files) != 2 || files[0] != (api.WorkflowFile{Path: "steps/build.md", Size: 8,
		SHA256: "e2824b547eab952da1f090d78a01e5354c309b1e0141c2a4c98ec49265492cef"}) || files[1].Path != "workflow.yaml" {
		t.Fatalf("manifest %+v size %d", files, size)
	}
}
