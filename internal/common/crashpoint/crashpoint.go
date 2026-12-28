package crashpoint

import (
	"os"
	"syscall"
)

const EnvVar = "PF_CRASH_AT"

var at = os.Getenv(EnvVar)

// SIGKILL, so no deferred function and no flush runs.
func At(point string) {
	if at == "" || at != point {
		return
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	select {}
}
