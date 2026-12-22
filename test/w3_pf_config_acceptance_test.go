// carries: packages/settings/src/store/config-*, packages/settings/src/model/config-file.ts, packages/hub/src/cells/reload.ts, apps/station/src/engine/*

package test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
)

// The input can be a task's stdin. Never inherit a connection or an agent identity.
func w3PF(t *testing.T, inst *v1Install, e w113Env, stdin string, args ...string) (string, int) {
	t.Helper()
	pfPath := filepath.Join(v1Bins(t), "pf")
	if inst != nil && inst.pfPath != "" {
		pfPath = inst.pfPath
	}
	if e.home == "" {
		e.home = t.TempDir()
	}
	xdg := filepath.Join(e.home, ".config")
	if err := os.MkdirAll(xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	env := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + e.home, "XDG_CONFIG_HOME=" + xdg}
	if e.socket != "" {
		env = append(env, "PF_DAEMON_SOCKET="+e.socket)
	}
	env = append(env, e.extra...)
	argv := make([]string, 0, len(args)+4)
	if e.config != "" {
		argv = append(argv, "--config", e.config)
	}
	if e.json {
		argv = append(argv, "--json")
	}
	argv = append(argv, args...)
	cmd := exec.Command(pfPath, argv...)
	cmd.Env = env
	cmd.Stdin = strings.NewReader(stdin)
	v1BusinessCmd(t, cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return string(out), ee.ExitCode()
		}
		t.Fatal(err)
	}
	return string(out), 0
}

func w3ConfigPath(t *testing.T, dir, server, apiKey string, ws []w113WS) string {
	t.Helper()
	return w113ConfigFile(t, fixtureConfigPath(dir), server, apiKey, "", ws)
}

func w3NewDaemon(t *testing.T, inst *v1Install, ws []w113WS, args ...string) (*w113Daemon, string) {
	t.Helper()
	server, apiKey := "http://127.0.0.1:1", "w3key"
	if inst != nil {
		server, apiKey = inst.url, inst.adminKey
	}
	cfg := w3ConfigPath(t, t.TempDir(), server, apiKey, ws)
	opts := []w113DOpt{w113DOptConfig(cfg)}
	if len(args) > 0 {
		opts = append(opts, w113DOptArgs(args...))
	}
	return w113NewDaemon(t, inst, opts...), cfg
}

func w3Status(t *testing.T, sock string) pfstatus.StatusResponse {
	t.Helper()
	st, _, err := engineStatus(sock)
	if err != nil {
		t.Fatalf("daemon status on %s: %v", sock, err)
	}
	return *st
}

func w3Text(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func w3SHA(t *testing.T, path string) string {
	t.Helper()
	sum := sha256.Sum256([]byte(w3Text(t, path)))
	return hex.EncodeToString(sum[:])
}

func w3TreeContains(t *testing.T, dir, needle string, skip ...string) string {
	t.Helper()
	found := ""
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if d.Type().IsRegular() && !contains(skip, path) && strings.Contains(w3Text(t, path), needle) {
			found = path
			return filepath.SkipAll
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func w3Update(t *testing.T, path string, section any, patch map[string]any) {
	t.Helper()
	_, cas := fixtureSection(t, path, section)
	if err := fixtureUpdate(t, path, section, patch, cas); err != nil {
		t.Fatal(err)
	}
}

func w3Outcome(t *testing.T, sock, key, class, status string) pfstatus.ReloadStatus {
	t.Helper()
	body := engineReloadOK(t, sock, "default")
	var reload pfstatus.ReloadStatus
	if err := json.Unmarshal([]byte(body), &reload); err != nil {
		t.Fatal(err)
	}
	for _, row := range reload.Outcomes {
		if row.Key == key && row.Class == class && row.Status == status {
			return reload
		}
	}
	t.Fatalf("missing %s/%s/%s in reload: %+v", key, class, status, reload)
	return reload
}

func w3Capacity(t *testing.T, sock string, want int) {
	t.Helper()
	if got := w3Status(t, sock).Queue.MaxConcurrent; got != want {
		t.Fatalf("station cap = %d, want %d", got, want)
	}
}

func TestConfigCommandFamilyAndSource(t *testing.T) {
	ws1, ws2 := t.TempDir(), t.TempDir()
	cfg := w3ConfigPath(t, t.TempDir(), "http://127.0.0.1:1", "SENTINELKEY", []w113WS{
		{key: ws1, projects: []string{"e2e"}}, {key: ws2, projects: []string{"otherproj"}},
	})
	hub := map[string]string{"hub": "default"}
	w3Update(t, cfg, hub, map[string]any{"server": "http://127.0.0.1:2"})
	value, _ := fixtureSection(t, cfg, hub)
	if value["server"] != "http://127.0.0.1:2" || value["api_key"] != nil {
		t.Fatal("expected only the public connection")
	}
	sha := w3SHA(t, cfg)
	out, code := w3PF(t, nil, w113Env{config: cfg}, "", "--server", "http://127.0.0.1:3", "queue")
	if code == 0 || !strings.Contains(out, "--server") || !strings.Contains(out, "refused") || !strings.Contains(out, "设置") || strings.Contains(out, "SENTINELKEY") || sha != w3SHA(t, cfg) {
		t.Fatalf("connection flag did not fail closed (exit %d)", code)
	}
	// The server is required; an optional value can be unset to inherit its default.
	_, version := fixtureSection(t, cfg, hub)
	if err := fixtureUpdate(t, cfg, hub, map[string]any{"server": nil}, version); err == nil || w3SHA(t, cfg) != sha {
		t.Fatal("accepted missing server")
	}
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 7})
	w3Update(t, cfg, "host", map[string]any{"max_jobs": nil})
	if host, _ := fixtureSection(t, cfg, "host"); host["max_jobs"] != nil {
		t.Fatal("explicit limit survived unset")
	}
	first, second := map[string]string{"workspace": ws1}, map[string]string{"workspace": ws2}
	_, other := fixtureSection(t, cfg, second)
	_, old := fixtureSection(t, cfg, first)
	w3Update(t, cfg, first, fixtureWorkspace("default", "e2e", "demo"))
	mapped, current := fixtureSection(t, cfg, first)
	projects := mapped["project"].(map[string]any)
	if len(projects) != 2 || projects["e2e"] == nil || projects["demo"] == nil {
		t.Fatal("workspace replacement lost projects")
	}
	sha = w3SHA(t, cfg)
	if err := fixtureUpdate(t, cfg, first, nil, old); err == nil || !strings.Contains(err.Error(), "ConfigConflict") || sha != w3SHA(t, cfg) {
		t.Fatal("stale section deletion did not conflict without writing")
	}
	if err := fixtureUpdate(t, cfg, first, nil, current); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(w3Text(t, cfg), ws1) {
		t.Fatal("removed workspace still has descendants")
	}
	if _, got := fixtureSection(t, cfg, second); got != other {
		t.Fatal("unsetting a workspace damaged its neighbor")
	}
}

func TestConfigWritePreservesBytes(t *testing.T) {
	ws := t.TempDir()
	original := fmt.Sprintf(`# install template comment

[host]
# keep this operator comment
max_jobs = 3

[hub.default]
server = "http://127.0.0.1:1"
user_id = "usr_root"

[workspace.%q]
name = "sample"
[workspace.%q.project.e2e]
hub = 'default'
`, ws, ws)
	path := fixtureRawConfig(t, fixtureConfigPath(t.TempDir()), original)
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	hub := map[string]string{"hub": "default"}
	_, cas := fixtureSection(t, path, hub)
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !before.ModTime().Equal(after.ModTime()) || w3Text(t, path) != original {
		t.Fatal("validation touched the file")
	}
	if err := fixtureUpdate(t, path, hub, map[string]any{"user_id": "someone"}, cas); err != nil {
		t.Fatal(err)
	}
	if got := w3Text(t, path); got != strings.Replace(original, "usr_root", "someone", 1) {
		t.Fatalf("unexpected change outside the edited line:\n%s", got)
	}
}

// A separate process is necessary both for actual SIGKILL and for writer contention.
func w3Writer(t *testing.T, path, point string, section any, patch map[string]any, cas string) *exec.Cmd {
	t.Helper()
	body, err := json.Marshal(map[string]any{"path": path, "section": section, "patch": patch, "cas": cas})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", fixtureSettings)
	cmd.Dir = v1Root(t)
	cmd.Env = []string{"HOME=" + t.TempDir(), "PATH=" + os.Getenv("PATH"), "PF_CRASH_AT=" + point}
	cmd.Stdin = strings.NewReader(string(body))
	cmd.Stderr = new(strings.Builder)
	return cmd
}

func TestConfigCrashAtomicAndMode(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "cold", "config.toml")
	section := map[string]string{"hub": "default"}
	w3Update(t, cfg, section, map[string]any{"server": "http://127.0.0.1:1"})
	private := func() {
		t.Helper()
		fi, err := os.Stat(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm() != 0600 {
			t.Fatalf("configuration mode %o, want 600", fi.Mode().Perm())
		}
	}
	private()
	original := w3Text(t, cfg)
	oldSHA := w3SHA(t, cfg)
	patch := map[string]any{"server": "http://127.0.0.1:2"}
	if err := os.Chmod(cfg, 0644); err != nil {
		t.Fatal(err)
	}
	w3Update(t, cfg, section, patch)
	private()
	newSHA := w3SHA(t, cfg)
	if newSHA == oldSHA {
		t.Fatal("empty update")
	}
	for _, point := range []string{"config.before-rename", "config.after-rename"} {
		if err := os.WriteFile(cfg, []byte(original), 0600); err != nil {
			t.Fatal(err)
		}
		_, cas := fixtureSection(t, cfg, section)
		cmd := w3Writer(t, cfg, point, section, patch, cas)
		err := cmd.Run()
		if ee, ok := err.(*exec.ExitError); !ok || ee.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
			t.Fatalf("%s: expected SIGKILL, got %v", point, err)
		}
		want := oldSHA
		if point == "config.after-rename" {
			want = newSHA
		}
		if sha := w3SHA(t, cfg); sha != want {
			t.Fatalf("%s: wrong side of rename, got %s", point, sha)
		}
		private()
		w3Update(t, cfg, section, patch)
		if w3SHA(t, cfg) != newSHA {
			t.Fatal("retry did not converge")
		}
	}
}

func TestConfigConcurrentSetsSerialize(t *testing.T) {
	cfg := w3ConfigPath(t, t.TempDir(), "http://127.0.0.1:1", "synthetic", []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	hub := map[string]string{"hub": "default"}
	writes := []struct {
		section    any
		key, value string
	}{
		{hub, "server", "http://127.0.0.1:2"}, {hub, "user_id", "concurrent-b"},
		{"host", "claude_bin", "/opt/concurrent-c"}, {"host", "socket", filepath.Join(t.TempDir(), "concurrent-d.sock")},
	}
	var cmds []*exec.Cmd
	for _, w := range writes {
		_, cas := fixtureSection(t, cfg, w.section)
		cmds = append(cmds, w3Writer(t, cfg, "", w.section, map[string]any{w.key: w.value}, cas))
	}
	for _, cmd := range cmds {
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
	}
	var retry []int
	for i, cmd := range cmds {
		if err := cmd.Wait(); err != nil {
			if ee, ok := err.(*exec.ExitError); !ok || ee.ExitCode() != 1 || cmd.Stderr.(*strings.Builder).String() != "ConfigConflict" {
				t.Fatalf("writer %d: %v", i, err)
			}
			retry = append(retry, i)
		}
	}
	if len(retry) != 2 || retry[0] >= 2 || retry[1] < 2 {
		t.Fatalf("expected one CAS conflict per section: %v", retry)
	}
	for _, i := range retry {
		w := writes[i]
		w3Update(t, cfg, w.section, map[string]any{w.key: w.value})
	}
	for _, w := range writes {
		value, _ := fixtureSection(t, cfg, w.section)
		if value[w.key] != w.value {
			t.Errorf("lost %s", w.key)
		}
	}
}

func TestConfigSharedValidationRefusalRepairAndDaemon(t *testing.T) {
	ws := t.TempDir()
	cfg := w3ConfigPath(t, t.TempDir(), "http://127.0.0.1:1", "test", []w113WS{{key: ws, projects: []string{"e2e"}}})
	sha := w3SHA(t, cfg)
	_, cas := fixtureSection(t, cfg, "host")
	if err := fixtureUpdate(t, cfg, "host", map[string]any{"max_jobs": 0}, cas); err == nil || !strings.Contains(err.Error(), "max_jobs") || w3SHA(t, cfg) != sha {
		t.Fatal("invalid limit not refused by name before writing")
	}
	// Invalid syntax cannot establish a CAS baseline. Repair the bad line before a service write.
	valid := w3Text(t, cfg)
	broken := strings.Replace(valid, `"http://127.0.0.1:1"`, "http://broken", 1)
	if broken == valid {
		t.Fatal("missing server line")
	}
	if err := os.WriteFile(cfg, []byte(broken), 0600); err != nil {
		t.Fatal(err)
	}
	if err := fixtureUpdate(t, cfg, "host", map[string]any{"max_jobs": 2}, cas); err == nil || w3Text(t, cfg) != broken {
		t.Fatal("writer accepted a broken document")
	}
	if err := os.WriteFile(cfg, []byte(valid), 0600); err != nil {
		t.Fatal(err)
	}
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 2})
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	d.start()
	w3Capacity(t, d.sock, 2)
	cold := w3ConfigPath(t, t.TempDir(), "http://127.0.0.1:1", "coldkey", []w113WS{{key: ws, projects: []string{"e2e"}}})
	other := w113NewDaemon(t, nil, w113DOptConfig(cold))
	other.start()
	if _, err := os.Stat(other.sock); err != nil {
		t.Fatal(err)
	}
}

func TestConfigAPIKeyWriteOnly(t *testing.T) {
	const sentinel = "w3sekretSENTINELvalue"
	ws := t.TempDir()
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: ws, projects: []string{"e2e"}}})
	hub := map[string]string{"hub": "default"}
	_, before := fixtureSection(t, cfg, hub)
	w3Update(t, cfg, hub, map[string]any{"api_key": sentinel})
	visible, after := fixtureSection(t, cfg, hub)
	if before == after || !strings.Contains(w3Text(t, cfg), sentinel) {
		t.Fatal("write-only key was not persisted or versioned")
	}
	if _, found := visible["api_key"]; found || strings.Contains(fmt.Sprint(visible), sentinel) {
		t.Fatal("key in public settings")
	}
	d.start()
	for _, asJSON := range []bool{false, true} {
		out, code := w3PF(t, nil, w113Env{config: cfg, socket: d.sock, json: asJSON}, "", "watch", "--host")
		if code != 0 || strings.Contains(out, sentinel) || (asJSON && !json.Valid([]byte(w113JSONDocOf(out)))) {
			t.Fatalf("watch failed or exposed a key (exit %d)", code)
		}
	}
	out, code := w3PF(t, nil, w113Env{config: cfg, socket: d.sock}, "", "--api-key", sentinel+"ARGV", "queue")
	if code == 0 || !strings.Contains(out, "--api-key") || !strings.Contains(out, "refused") || strings.Contains(out, sentinel) {
		t.Fatal("connection argument accepted or echoed")
	}
	for _, path := range []string{d.logPath, filepath.Join(d.dataDir, "cells", "default", "events"), ws} {
		if found := w3TreeContains(t, path, sentinel, cfg); found != "" {
			t.Fatalf("sentinel leaked at %s", found)
		}
	}
}

func TestConfigStepAgentRefused(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	// Use the dispatch's identity in the step process, never the test runner's connection.
	const script = `const http=require('node:http');
if(!process.env.PF_STEP_TOKEN) process.exit(1);
for(const path of ['/config/check','/config/reload']) {
 const req=http.request({socketPath:process.env.PF_DAEMON_SOCKET,method:'POST',path,
 headers:{authorization:'Bearer '+process.env.PF_STEP_TOKEN,'content-type':'application/json'}},res=>{
 let text='';res.on('data',b=>text+=b);res.on('end',()=>{
 if(res.statusCode!==403||!text.includes('DAEMON-403'))process.exitCode=1; else console.log(path+': refused');
 });});req.end('{}');
}`
	probe := "node -e " + shellQuote(script)
	plan := envelopeVehicle()
	plan[0]["run"] = []string{probe}
	wi := inst.newWI(t, "step checks configuration access", plan, nil)
	dir := submitSessionPlan(t, d, wi)
	waitUntil(t, 90*time.Second, "no dispatched configuration probe", func() bool {
		for _, e := range fakeJournal(t, dir) {
			if e["type"] == "run" && e["cmd"] == probe {
				out, _ := e["output"].(string)
				if e["exit_code"] != float64(0) || !strings.Contains(out, "/config/check: refused") || !strings.Contains(out, "/config/reload: refused") {
					t.Fatal("step was not refused at both configuration routes")
				}
				return true
			}
		}
		return false
	})
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	stepEnv := w113Env{extra: []string{"PF_WI_ID=wi_step", "PF_DAEMON_ID=daemon_step"}}
	for _, args := range [][]string{{"doctor"}, {"workflows", "list"}, {"--profile", "default", "queue"}, {"file", "create", "--project", "e2e", "--goal", "x"}} {
		out, code := w3PF(t, nil, stepEnv, "", args...)
		if code == 0 || !strings.Contains(out, "DAEMON-403") {
			t.Fatalf("step not refused by CLI: %v (%d)", args, code)
		}
	}
}

func TestConfigReloadLiveCapAndOutcomes(t *testing.T) {
	ws := t.TempDir()
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: ws, projects: []string{"e2e"}}})
	d.start()
	pid := d.cmd.Process.Pid
	for _, cap := range []int{3, 2} {
		w3Update(t, cfg, "host", map[string]any{"max_jobs": cap})
		w3Outcome(t, d.sock, "host.max_jobs", "live", "applied")
		w3Capacity(t, d.sock, cap)
	}
	out, code := w3PF(t, nil, w113Env{config: cfg, socket: d.sock}, "", "watch", "--host")
	if code != 0 || !strings.Contains(out, "max: 2") {
		t.Fatalf("live cap missing from watch: %q", out)
	}
	hub := map[string]string{"hub": "default"}
	w3Update(t, cfg, hub, map[string]any{"server": "http://127.0.0.1:2"})
	code, out = engineReload(d.sock, "default")
	if code != http.StatusConflict || !strings.Contains(out, "DAEMON-409") || !strings.Contains(out, "new profile") {
		t.Fatalf("connection change: HTTP %d %s", code, out)
	}
	w3Capacity(t, d.sock, 2)
	w3Update(t, cfg, hub, map[string]any{"server": "http://127.0.0.1:1"})
	engineReloadOK(t, d.sock, "default")
	if err := fixtureProject(t, cfg, ws, "demo", map[string]any{"hub": "default"}); err != nil {
		t.Fatal(err)
	}
	w3Outcome(t, d.sock, "[workspace]", "next-claim", "next-claim")
	w3Capacity(t, d.sock, 2)
	if d.cmd.Process.Pid != pid {
		t.Fatal("station restarted on live edit")
	}
}

func w3ReloadDaemon(t *testing.T, inst *v1Install, ws string) *w113Daemon {
	t.Helper()
	cfg := w3ConfigPath(t, t.TempDir(), inst.url, inst.adminKey, []w113WS{{key: ws, projects: []string{"e2e"}}})
	w3Update(t, cfg, "host", map[string]any{"default_models": fixtureHostChain})
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	return d
}

func w3Unmapped(t *testing.T, inst *v1Install, d *w113Daemon, project string) {
	t.Helper()
	wi := w113SessionWI(t, inst, project, "unmapped placement", envelopeVehicle())
	out, code := w3PF(t, inst, w113Env{config: d.config, socket: d.sock}, "", "submit", wi)
	if code == 0 || !strings.Contains(out, "DAEMON-412") || !strings.Contains(out, project) {
		t.Fatalf("unmapped ticket: exit %d %q", code, out)
	}
	if _, err := os.Stat(filepath.Join(w113RunDir(d, wi), "run.json")); !os.IsNotExist(err) {
		t.Fatal("unmapped submission created a run")
	}
}

func TestConfigReloadMappingAdditionWithoutRestart(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "w3new")
	ws := t.TempDir()
	d := w3ReloadDaemon(t, inst, ws)
	pid := d.cmd.Process.Pid
	claim := func(project, goal string) {
		t.Helper()
		wi := w113SessionWI(t, inst, project, goal, envelopeVehicle())
		d.pfWant(inst, -1, "submit", wi)
		dir := w113RunDir(d, wi)
		waitUntil(t, 90*time.Second, "run never opened for "+wi, func() bool { return boundaryStatus(t, dir) != "" })
		w113WaitRunDone(t, dir, 120*time.Second)
		w113CheckRoute(t, d, wi, project, ws)
	}
	claim("e2e", "initial placement")
	w3Unmapped(t, inst, d, "w3new")
	if err := fixtureProject(t, d.config, ws, "w3new", map[string]any{"hub": "default"}); err != nil {
		t.Fatal(err)
	}
	fixtureProjectSettings(t, inst, "w3new", w079Models(fixtureHostChain[0]))
	engineReloadOK(t, d.sock, "default")
	claim("e2e", "original project after reload")
	claim("w3new", "added project after reload")
	if d.cmd.Process.Pid != pid {
		t.Fatal("station restarted on mapping addition")
	}
}

func TestConfigReloadRemovalInFlightRefused(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	d := w3ReloadDaemon(t, inst, ws)
	hold := t.TempDir()
	wi := w113SessionWI(t, inst, "e2e", "hold across mapping edit", []map[string]any{holdAction("fix", hold)})
	d.pfWant(inst, -1, "submit", wi)
	waitHeld(t, hold, 90*time.Second)
	defer releaseHold(t, hold)
	dir := w113RunDir(d, wi)
	if status := boundaryStatus(t, dir); status != "active" {
		t.Fatalf("held ticket: %s", status)
	}
	check := func(projects ...string) (int, string) {
		body, err := json.Marshal(map[string]any{"mapping": []map[string]any{{"workspace": ws, "projects": projects}}})
		if err != nil {
			t.Fatal(err)
		}
		return w348UDS(t, d.sock, "POST", "/config/check", map[string]string{"Content-Type": "application/json"}, string(body))
	}
	if code, out := check("e2e", "w3other"); code != 200 {
		t.Fatalf("pure addition refused: %d %s", code, out)
	}
	if err := fixtureProject(t, d.config, ws, "w3other", map[string]any{"hub": "default"}); err != nil {
		t.Fatal(err)
	}
	engineReloadOK(t, d.sock, "default")
	before := w3SHA(t, d.config)
	if code, out := check("w3other"); code != http.StatusConflict || !strings.Contains(out, wi) {
		t.Fatalf("stranding edit: %d %s", code, out)
	}
	if w3SHA(t, d.config) != before || boundaryStatus(t, dir) != "active" {
		t.Fatal("refused re-route changed mapping or held run")
	}
}

func TestConfigReloadRemovalWithoutInFlight(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "w3new")
	ws := t.TempDir()
	d, cfg := w3NewDaemon(t, inst, []w113WS{{key: ws, projects: []string{"e2e", "w3new"}}})
	d.start()
	pid := d.cmd.Process.Pid
	if err := fixtureProject(t, cfg, ws, "w3new", nil); err != nil {
		t.Fatal(err)
	}
	engineReloadOK(t, d.sock, "default")
	value, _ := fixtureSection(t, cfg, map[string]string{"workspace": ws})
	projects := value["project"].(map[string]any)
	if len(projects) != 1 || projects["e2e"] == nil {
		t.Fatal("removal damaged remaining mapping")
	}
	if d.cmd.Process.Pid != pid {
		t.Fatal("station restarted on removal")
	}
	w3Unmapped(t, inst, d, "w3new")
}

func TestConfigReloadRestartOnlyPending(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	d.start()
	pid := d.cmd.Process.Pid
	w3Update(t, cfg, "host", map[string]any{"harness_root": t.TempDir()})
	reload := w3Outcome(t, d.sock, "harness_root", "restart-only", "pending-restart")
	if strings.Join(reload.Pending, ",") != "harness_root" {
		t.Fatalf("wrong pending set: %v", reload.Pending)
	}
	status := w3Status(t, d.sock)
	if status.Reload == nil || strings.Join(status.Reload.Pending, ",") != "harness_root" || d.cmd.Process.Pid != pid {
		t.Fatal("pending change lost or applied early")
	}
	out, code := w3PF(t, nil, w113Env{config: cfg, socket: d.sock}, "", "watch", "--host")
	if code != 0 || !strings.Contains(out, "harness_root") || !strings.Contains(strings.ToLower(out), "pending") || strings.Contains(out, "operator_agent_dir") {
		t.Fatalf("unexpected restart report: %s", out)
	}
	d.stop()
	d2 := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	d2.start()
	if s := w3Status(t, d2.sock); s.Reload != nil && len(s.Reload.Pending) != 0 {
		t.Fatal("restart left pending changes")
	}
}

func TestConfigReloadBadFileInert(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	d.start()
	pid := d.cmd.Process.Pid
	before := w3Status(t, d.sock).Queue.MaxConcurrent
	broken := w3Text(t, cfg) + "\n[host]\nmax_jobs = 0\n"
	if err := os.WriteFile(cfg, []byte(broken), 0600); err != nil {
		t.Fatal(err)
	}
	code, out := engineReload(d.sock, "default")
	if code != http.StatusBadRequest || !strings.Contains(out, "max_jobs") {
		t.Fatalf("broken reload: %d %s", code, out)
	}
	if d.cmd == nil || d.cmd.Process.Pid != pid {
		t.Fatal("station died or restarted on bad reload")
	}
	w3Capacity(t, d.sock, before)
	events := filepath.Join(d.dataDir, "cells", "default", "events", "daemon.jsonl")
	if raw, err := os.ReadFile(events); err == nil && strings.Contains(string(raw), "config_reload") {
		t.Fatal("bad reload wrote event")
	} else if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestConfigReloadFlagOverrideAndOpsMax(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}}, "--max-concurrent-jobs", "3")
	d.start()
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 9})
	w3Outcome(t, d.sock, "host.max_jobs", "live", "overridden")
	w3Capacity(t, d.sock, 3)
	other, path := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	other.start()
	for _, limit := range []int{2, 7, 5} {
		w3Update(t, path, "host", map[string]any{"max_jobs": limit})
		engineReloadOK(t, other.sock, "default")
		w3Capacity(t, other.sock, limit)
	}
	w3Update(t, path, "host", map[string]any{"stall_window": "12m"})
	engineReloadOK(t, other.sock, "default")
	w3Capacity(t, other.sock, 5)
}

func TestConfigReloadFlagPinnedStepTimeout(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}}, "--step-timeout", "5m")
	d.start()
	pid := d.cmd.Process.Pid
	w3Update(t, cfg, "host", map[string]any{"step_timeout": "9m"})
	w3Outcome(t, d.sock, "step_timeout", "live", "overridden")
	if st := w3Status(t, d.sock).Supervision; st == nil || st.StepTimeout != "5m0s" {
		t.Fatalf("pinned timeout overwritten: %+v", st)
	}
	w3Update(t, cfg, "host", map[string]any{"stall_window": "4m"})
	engineReloadOK(t, d.sock, "default")
	st := w3Status(t, d.sock).Supervision
	if st == nil || st.StepTimeout != "5m0s" || st.StallWindow != "4m0s" {
		t.Fatalf("wrong bounds after unrelated edit: %+v", st)
	}
	if d.cmd.Process.Pid != pid {
		t.Fatal("station restarted across a pinned reload")
	}
}

func TestConfigHandEditNeedsReload(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	d.start()
	pid := d.cmd.Process.Pid
	before := w3Status(t, d.sock).Queue.MaxConcurrent
	if before < 1 {
		t.Fatal("missing resource default")
	}
	want := before + 1
	edited := w3Text(t, cfg) + fmt.Sprintf("\n[host]\nmax_jobs = %d\n", want)
	if err := os.WriteFile(cfg, []byte(edited), 0600); err != nil {
		t.Fatal(err)
	}
	w3Capacity(t, d.sock, before)
	engineReloadOK(t, d.sock, "default")
	w3Capacity(t, d.sock, want)
	if d.cmd.Process.Pid != pid {
		t.Fatal("station restarted on explicit reload")
	}
}

func TestConfigWriteWithoutDaemonReportsNextStart(t *testing.T) {
	d, cfg := w3NewDaemon(t, nil, []w113WS{{key: t.TempDir(), projects: []string{"e2e"}}})
	if _, err := os.Stat(d.sock); !os.IsNotExist(err) {
		t.Fatal("unexpected running station")
	}
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 7})
	host, _ := fixtureSection(t, cfg, "host")
	if host["max_jobs"] != float64(7) {
		t.Fatal("offline write did not land")
	}
	d.start()
	w3Capacity(t, d.sock, 7)
}

func TestDocsNamePFConfig(t *testing.T) {
	root := v1Root(t)
	for _, rel := range []string{"docs/reference/config.md", "skills/polyforge/verbs/extensions.md"} {
		s := w3Text(t, filepath.Join(root, rel))
		if strings.Contains(s, "Edit the table, then restart") || strings.Contains(s, "pf config set") {
			t.Fatalf("%s teaches a retired configuration path", rel)
		}
		if !strings.Contains(s, "config.toml") || !(strings.Contains(strings.ToLower(s), "settings") || strings.Contains(s, "设置")) {
			t.Fatalf("%s must name the settings page and config.toml", rel)
		}
	}
	routes := w3Text(t, filepath.Join(root, "docs/reference/uds-routes.md"))
	if !strings.Contains(routes, "/config/reload") || !strings.Contains(strings.ToLower(routes), "local") {
		t.Fatal("document the local reload entry point")
	}
	for _, line := range strings.Split(routes, "\n") {
		if strings.HasPrefix(line, "| POST |") && strings.Contains(line, "`/config/reload`") && strings.Contains(line, "DAEMON-403") && strings.Contains(strings.ToLower(line), "step") {
			return
		}
	}
	t.Fatal("reload route must document step refusal")
}
