package capsule

import "testing"

func TestMaxGitRequestBodyBytes(t *testing.T) {
	if MaxGitRequestBodyBytes != int64(1)<<30 {
		t.Fatalf("MaxGitRequestBodyBytes = %d, want 1 GiB", MaxGitRequestBodyBytes)
	}
	if MaxGitRequestBodyBytes < 10*MaxTaskBlobBytes {
		t.Fatalf("MaxGitRequestBodyBytes = %d, must stay at or above the 10× carrier bound %d", MaxGitRequestBodyBytes, 10*MaxTaskBlobBytes)
	}
}

func TestBlobLimits(t *testing.T) {
	if MaxBlobBytes != 16<<20 || MaxTaskBlobBytes != 100<<20 {
		t.Fatalf("blob limits: capsule %d, task %d; want 16 and 100 MiB", MaxBlobBytes, MaxTaskBlobBytes)
	}
}
