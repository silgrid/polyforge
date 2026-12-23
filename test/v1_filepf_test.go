package test

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// v1FilePf runs one pf CLI as a human session against sock and answers stdout, stderr and exit code apart.
func v1FilePf(t *testing.T, inst *v1Install, sock string, args ...string) (out, errOut string, code int) {
	t.Helper()
	home := t.TempDir()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "XDG_CONFIG_HOME=" + home, "PF_SERVER=" + inst.url,
		"PF_API_KEY=" + inst.adminKey, "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET=" + sock}
	v1BusinessCmd(t, cmd)
	var o, e strings.Builder
	cmd.Stdout, cmd.Stderr = &o, &e
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return o.String(), e.String(), code
}
