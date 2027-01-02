package test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type hostProc struct {
	t                      *testing.T
	sock, dataDir, logPath string
	cmd                    *exec.Cmd
	exit                   chan error
	session                string
}

var spawnedHosts sync.Map

const (
	noSession            = "00000000-0000-4000-8000-000000000000"
	stationListenError   = "Could not listen on the configured workstation address"
	stationListenRetries = 5
)

func retryStationListen(try func(last bool) bool) {
	for attempt := 1; attempt <= stationListenRetries; attempt++ {
		if !try(attempt == stationListenRetries) {
			return
		}
	}
}

func (p *hostProc) startWithPortRetry(bound time.Duration, spawn func()) {
	p.t.Helper()
	retryStationListen(func(last bool) bool {
		spawn()
		answered, exited, werr := awaitAnsweredFace(p.sock, time.Now().Add(bound), p.exit)
		if answered {
			return false
		}
		if !exited {
			p.stop()
			p.t.Fatalf("daemon never answered on %s within %v (log tail: %s)", p.sock, bound, p.logTail())
		}
		p.cmd = nil
		log := p.logTail()
		if !last && strings.Contains(log, stationListenError) {
			return true
		}
		p.t.Fatalf("daemon exited during startup: %v (log tail: %s)", werr, log)
		return false
	})
}

func (p *hostProc) bootWithPortRetry(bound time.Duration, spawn func()) (served bool, output string, code int) {
	p.t.Helper()
	retryStationListen(func(last bool) bool {
		spawn()
		served, output, code = p.awaitStarted(bound)
		return !served && code != exitDegraded && !last && strings.Contains(output, stationListenError)
	})
	return served, output, code
}

func (p *hostProc) setting(name string) string {
	for _, list := range [][]string{p.cmd.Args, p.cmd.Env} {
		for _, kv := range slices.Backward(list) {
			if v, ok := strings.CutPrefix(kv, name+"="); ok {
				return v
			}
		}
	}
	return ""
}

func (p *hostProc) openSession(t *testing.T) string {
	t.Helper()
	if p.cmd == nil {
		return noSession
	}
	if p.session != "" {
		return p.session
	}
	jar, _ := cookiejar.New(nil)
	pages := &http.Client{Jar: jar, Timeout: 30 * time.Second}
	waitUntil(t, 60*time.Second, "a session on the host", func() bool {
		at := stationPagesLine.FindStringSubmatch(v1ReadString(p.logPath))
		if at == nil {
			return false
		}
		call := func(method, path string, body any) map[string]any {
			raw, _ := json.Marshal(body)
			req, _ := http.NewRequest(method, "http://"+at[1]+path, bytes.NewReader(raw))
			req.Header.Set("Origin", "http://"+at[1])
			req.Header.Set("Content-Type", "application/json")
			resp, err := pages.Do(req)
			if err != nil {
				return nil
			}
			defer resp.Body.Close()
			var answer map[string]any
			_ = json.NewDecoder(resp.Body).Decode(&answer)
			return answer
		}
		call("POST", "/api/web-auth", map[string]any{"password": p.setting("PF_STATION_PASSWORD")})
		answer := call("POST", "/api/agent/new", map[string]any{"type": "ensure_session", "harness": "pi", "cwd": p.setting("PF_STATION_WORKSPACE")})
		id, _ := answer["sessionId"].(string)
		if id != "" {
			call("POST", "/api/agent/"+id, map[string]any{"type": "get_state"})
			p.session = id
		} else if answer != nil {
			t.Logf("open a session: %v", answer)
		}
		return id != ""
	})
	return p.session
}

func submitInSession(t *testing.T, cmd *exec.Cmd, sock string) {
	t.Helper()
	if !submits(cmd.Args[1:]) || slices.ContainsFunc(cmd.Env, func(kv string) bool { return strings.HasPrefix(kv, "PF_STATION_SESSION=") }) {
		return
	}
	for _, kv := range cmd.Env {
		if v, ok := strings.CutPrefix(kv, "PF_DAEMON_SOCKET="); ok {
			sock = v
		}
	}
	session := noSession
	if host, ok := spawnedHosts.Load(sock); ok {
		session = host.(*hostProc).openSession(t)
	}
	cmd.Env = append(cmd.Env, "PF_STATION_SESSION="+session)
}

func (p *hostProc) flags(piBin, workflowsDir string, more ...string) []string {
	return append([]string{
		"--socket", p.sock,
		"--data-dir", p.dataDir,
		"--workflows-dir", workflowsDir,
		"--pi-bin", piBin,
		"--claude-bin", "/nonexistent/claude-test-guard",
	}, more...)
}

var hostGitIdentity = []string{
	"GIT_AUTHOR_NAME=pf-e2e",
	"GIT_AUTHOR_EMAIL=pf-e2e@invalid",
	"GIT_COMMITTER_NAME=pf-e2e",
	"GIT_COMMITTER_EMAIL=pf-e2e@invalid",
}

func hostEnv(home, xdg string, more ...string) []string {
	env := append([]string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + xdg,
		fakepiTestPIDEnv + "=" + os.Getenv(fakepiTestPIDEnv),
	}, hostGitIdentity...)
	return append(env, more...)
}

// The release entry's own /usr/bin/env assignment takes precedence over cmd.Env.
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
	p.cmd, p.exit, p.session = cmd, exit, ""
	spawnedHosts.Store(p.sock, p)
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
		p.cmd = nil
		p.t.Fatalf("daemon exited during startup: %v (log tail: %s)", werr, p.logTail())
	case !answered:
		p.t.Fatalf("daemon never answered on %s within %v (log tail: %s)", p.sock, bound, p.logTail())
	}
}

func (p *hostProc) awaitStarted(bound time.Duration) (served bool, output string, code int) {
	p.t.Helper()
	answered, exited, degraded, werr := awaitStart(p.sock, p.logPath, time.Now().Add(bound), p.exit)
	switch {
	case answered:
		return true, p.logTail(), 0
	case degraded:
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

func (p *hostProc) crash() {
	p.t.Helper()
	if p.cmd == nil || p.cmd.Process == nil {
		p.t.Fatal("crash: daemon not running")
	}
	// A push in flight is a git child that outlives the SIGKILL and goes on writing the bare repo: collect those
	// children first.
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
