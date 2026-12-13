// Package capsule defines the Git limits shared by the proxy and pre-receive hook.
package capsule

const (
	MaxBlobBytes = 16 << 20
	// Task repositories carry existing assets that wouldn't fit in the capsule chain.
	MaxTaskBlobBytes       = 100 << 20
	MaxGitRequestBodyBytes = int64(1) << 30
)
