package test

import (
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/testenv"
)

// ambientAgentEnv are the entries a run must never inherit from the shell
// that started it (polyforge#286 dev.29 T0): a station token or task id of
// the session around the run would make every pf the run starts a step or
// task agent of that session's station, and NODE_ENV=production (a Pi Web
// session's environment) switches node libraries the TS pf and the TS
// station load. testenv.Main drops the Go-era markers (PF_WI_ID,
// PF_DAEMON_ID, PF_DAEMON_SOCKET, …) itself.
var ambientAgentEnv = []string{"PF_STEP_TOKEN", "PF_TASK_TOKEN", "PF_TASK_ID", "NODE_ENV"}

// TestMain isolates HOME/XDG/POLYFORGE_*/TMPDIR/git config so no test can
// touch the real install or leave temp files behind, drops the ambient
// agent identity (ambientAgentEnv), hands every fakepi agent this binary's
// pid (it exits once the binary is gone, see fakepiTestPIDEnv), stamps the
// run marker the process sweeps find this run's processes by
// (sweepMarkerEnv), and at exit fails the run if any process of this run
// is still alive.
func TestMain(m *testing.M) {
	for _, k := range ambientAgentEnv {
		os.Unsetenv(k)
	}
	os.Setenv(fakepiTestPIDEnv, strconv.Itoa(os.Getpid()))
	os.Setenv(sweepMarkerEnv, strconv.Itoa(os.Getpid())+"-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	testenv.Main(m, binDirAtExit)
}
