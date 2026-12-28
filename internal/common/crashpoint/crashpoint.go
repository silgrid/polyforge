// Package crashpoint lets a crash test kill the process at an exact step of its work.
package crashpoint

import (
	"os"
	"syscall"
)

const EnvVar = "PF_CRASH_AT"

var at = os.Getenv(EnvVar)

// At kills the process with SIGKILL, so no deferred function and no flush runs.
func At(point string) {
	if at == "" || at != point {
		return
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	select {}
}
