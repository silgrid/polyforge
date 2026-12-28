package test

import (
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/testenv"
)

// A station token or task id of the session around it would make every pf of the run an agent of that session.
var ambientAgentEnv = []string{"PF_STEP_TOKEN", "PF_TASK_TOKEN", "PF_TASK_ID", "NODE_ENV"}

func TestMain(m *testing.M) {
	for _, k := range ambientAgentEnv {
		os.Unsetenv(k)
	}
	os.Setenv(fakepiTestPIDEnv, strconv.Itoa(os.Getpid()))
	os.Setenv(sweepMarkerEnv, strconv.Itoa(os.Getpid())+"-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	testenv.Main(m, binDirAtExit)
}
