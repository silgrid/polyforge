package test

import (
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/testenv"
)

// ambientAgentEnv must never reach a run: a station token or a task id of the session around it would make every pf the run starts
// an agent of that session, and NODE_ENV=production switches the node libraries. testenv.Main drops PF_WI_ID and its like.
// PF_DAEMON_ID, PF_DAEMON_SOCKET, …) itself.
var ambientAgentEnv = []string{"PF_STEP_TOKEN", "PF_TASK_TOKEN", "PF_TASK_ID", "NODE_ENV"}

// TestMain keeps every test away from the real install and fails the run when one of its processes is still alive at exit.
func TestMain(m *testing.M) {
	for _, k := range ambientAgentEnv {
		os.Unsetenv(k)
	}
	os.Setenv(fakepiTestPIDEnv, strconv.Itoa(os.Getpid()))
	os.Setenv(sweepMarkerEnv, strconv.Itoa(os.Getpid())+"-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	testenv.Main(m, binDirAtExit)
}
