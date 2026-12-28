package test

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// hostProc is one station process; the daemon fixtures embed it and add their own argv and environment.
type hostProc struct {
	t                      *testing.T
	sock, dataDir, logPath string
	cmd                    *exec.Cmd
	exit                   chan error // the process's exit, then closed
}

// flags are the station flags every fixture passes; a later flag wins.
func (p *hostProc) flags(piBin, workflowsDir string, more ...string) []string {
	return append([]string{
		"--socket", p.sock,
		"--data-dir", p.dataDir,
		"--workflows-dir", workflowsDir,
		"--pi-bin", piBin,
		// Never the host's real claude; a test opts in with its own --claude-bin.
		"--claude-bin", "/nonexistent/claude-test-guard",
	}, more...)
}

var hostGitIdentity = []string{
	"GIT_AUTHOR_NAME=pf-e2e",
	"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
	"GIT_COMMITTER_NAME=pf-e2e",
	"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
}

// hostEnv is the whole environment of a station that inherits none.
func hostEnv(home, xdg string, more ...string) []string {
	env := append([]string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + xdg,
		// The pid fakepi watches (proc_hygiene_test.go).
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
	}, hostGitIdentity...)
	return append(env, more...)
}

// setStationWorkspace changes the release entry's own /usr/bin/env assignment, which takes precedence over cmd.Env.
func setStationWorkspace(cmd *exec.Cmd, workspace string) {
	for i, arg := range cmd.Args {
		if strings.HasPrefix(arg, "PF_STATION_WORKSPACE=") {
			cmd.Args[i] = "PF_STATION_WORKSPACE=" + workspace
		}
	}
}

func (p *hostProc) spawn(host engineHost, cmd *exec.Cmd) {
	p.t.Helper()
	logf, err := os.Create(p.logPath)
	if err != nil {
		p.t.Fatal(err)
	}
	defer logf.Close()
	cmd.Stdout, cmd.Stderr = logf, logf
	ownGroup(cmd)
	host.prepare(cmd)
	if err := cmd.Start(); err != nil {
		p.t.Fatal(err)
	}
	exit := make(chan error, 1)
	p.cmd, p.exit = cmd, exit
	go func() {
		exit <- cmd.Wait()
		close(exit)
	}()
}

func (p *hostProc) awaitUp(bound time.Duration) {
	p.t.Helper()
	answered, exited, werr := awaitAnsweredFace(p.sock, time.Now().Add(bound), p.exit)
	switch {
	case exited:
		p.cmd = nil // it exited by itself: stop() must be a no-op
		p.t.Fatalf("daemon exited during startup: %v (log tail: %s)", werr, p.logTail())
	case !answered:
		p.t.Fatalf("daemon never answered on %s within %v (log tail: %s)", p.sock, bound, p.logTail())
	}
}

// awaitStarted waits for the station to answer or for its start to fail; doing neither fails the test.
func (p *hostProc) awaitStarted(bound time.Duration) (served bool, output string, code int) {
	p.t.Helper()
	answered, exited, degraded, werr := awaitStart(p.sock, p.logPath, time.Now().Add(bound), p.exit)
	switch {
	case answered:
		return true, p.logTail(), 0
	case degraded: // the release entry's refused start: verified alive and serving its pages, then stopped
		out := p.logTail()
		p.stop()
		return false, out, exitDegraded
	case exited:
		p.cmd = nil
		c := -1
		if ee, ok := werr.(*exec.ExitError); ok {
			c = ee.ExitCode()
		}
		return false, p.logTail(), c
	}
	p.stop()
	p.t.Fatalf("daemon neither served nor exited within %v (log tail: %s)", bound, p.logTail())
	return false, "", 0
}

func (p *hostProc) logTail() string {
	raw, err := os.ReadFile(p.logPath)
	if err != nil {
		return fmt.Sprintf("(unreadable log: %v)", err)
	}
	if len(raw) > 4096 {
		raw = raw[len(raw)-4096:]
	}
	return string(raw)
}

// stop sends SIGTERM first, then kills what is left of the process group. Idempotent.
func (p *hostProc) stop() {
	if p.cmd == nil || p.cmd.Process == nil {
		return
	}
	_ = p.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-p.exit:
	case <-time.After(10 * time.Second):
		killGroup(p.cmd)
		<-p.exit
	}
	killGroup(p.cmd)
	p.cmd = nil
}

// crash kills the daemon alone: the crash scenarios need the agents to survive.
func (p *hostProc) crash() {
	p.t.Helper()
	if p.cmd == nil || p.cmd.Process == nil {
		p.t.Fatal("crash: daemon not running")
	}
	// A push in flight is a git child that outlives the SIGKILL and goes on writing the bare repo: collect those children first and
	// let them end after the kill.
	gits := gitDescendants(p.cmd.Process.Pid)
	_ = p.cmd.Process.Kill()
	<-p.exit
	p.cmd = nil
	waitPIDsGone(gits, 10*time.Second)
}

func pfCommand(t *testing.T, inst *v1Install, apiKey, sock string, args ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+inst.url, "PF_API_KEY="+apiKey, "PF_USER_ID=usr_root")
	if sock != "" {
		cmd.Env = append(cmd.Env, underTest.cliEnv(sock)...)
	}
	return cmd
}

func runPf(t *testing.T, cmd *exec.Cmd) (stdout, stderr string, code int) {
	t.Helper()
	var out, errOut strings.Builder
	code = runPfTo(t, cmd, &out, &errOut)
	return out.String(), errOut.String(), code
}

func runPfMixed(t *testing.T, cmd *exec.Cmd) (string, int) {
	t.Helper()
	var out strings.Builder
	code := runPfTo(t, cmd, &out, &out)
	return out.String(), code
}

func runPfTo(t *testing.T, cmd *exec.Cmd, out, errOut *strings.Builder) int {
	t.Helper()
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = out, errOut
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", cmd.Args[1:], err)
		}
		return ee.ExitCode()
	}
	return 0
}
