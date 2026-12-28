package test

// The end-to-end harness: the real pf, aihub and fakepi binaries run as OS processes and are judged by wire, git and process
// state alone. Every test gets its own install, a free loopback port and cleanups that kill every process it started.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/conformance/go/oracle/naming"
	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
	"github.com/silgrid/polyforge/conformance/go/oracle/protocol"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/testenv"
)

var (
	v1BinOnce sync.Once
	v1BinDir  string
	v1BinErr  error
)

// v1Root is the module root: the tests run in test/.
func v1Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	return root
}

// v1Bins puts pf, aihub and fakepi into one shared temp dir; the TS pf needs the root `npm ci`.
// PFV1_COVER_BINS builds the Go ones instrumented and points GOCOVERDIR at <dir>/covdata.
// PFV1_PREBUILT_BINS=<dir> (test/e2e-parallel.sh) links prebuilt ones instead of building.
// PF_UNDER_TEST and FAKEPI_BIN replace one binary each.
func v1Bins(t *testing.T) string {
	t.Helper()
	v1BinOnce.Do(func() {
		// Coverage data stays outside the run's private TMPDIR, which must end empty.
		parent := ""
		if os.Getenv("PFV1_COVER_BINS") != "" {
			parent = testenv.OrigTempDir()
		}
		dir, err := os.MkdirTemp(parent, "pfv1-bins")
		if err != nil {
			v1BinErr = err
			return
		}
		given := map[string]string{"pf": os.Getenv("PF_UNDER_TEST"), "fakepi": os.Getenv("FAKEPI_BIN")}
		if pre := os.Getenv("PFV1_PREBUILT_BINS"); pre != "" && os.Getenv("PFV1_COVER_BINS") == "" {
			for _, name := range []string{"pf", "aihub", "fakepi"} {
				if given[name] == "" {
					given[name] = filepath.Join(pre, name)
				}
			}
		}
		var pkgs []string
		for _, b := range []struct{ name, pkg string }{{"aihub", "./cmd/aihub"}, {"fakepi", "./test/fakepi"}} {
			if given[b.name] == "" {
				pkgs = append(pkgs, b.pkg)
				continue
			}
			if v1BinErr = placeUnderTest(given[b.name], filepath.Join(dir, b.name), false); v1BinErr != nil {
				return
			}
		}
		if given["pf"] != "" {
			if v1BinErr = placeUnderTest(given["pf"], filepath.Join(dir, "pf"), true); v1BinErr != nil {
				return
			}
		} else if v1BinErr = buildTSPf(v1Root(t), filepath.Join(dir, "pf")); v1BinErr != nil {
			return
		}
		if len(pkgs) == 0 {
			v1BinDir = dir
			return
		}
		build := exec.Command("go", append([]string{"build", "-o", dir + "/"}, pkgs...)...)
		if os.Getenv("PFV1_COVER_BINS") != "" {
			build = exec.Command("go", append([]string{"build", "-cover", "-coverpkg=./...",
				"-o", dir + "/"}, pkgs...)...)
			covDir := filepath.Join(dir, "covdata")
			if err := os.MkdirAll(covDir, 0o755); err != nil {
				v1BinErr = err
				return
			}
			os.Setenv("GOCOVERDIR", covDir) // every spawned process inherits it
		}
		build.Dir = v1Root(t)
		build.Env = append(os.Environ(), "GOWORK=off")
		if out, err := build.CombinedOutput(); err != nil {
			v1BinErr = fmt.Errorf("build binaries: %v: %s", err, out)
			return
		}
		v1BinDir = dir
	})
	if v1BinErr != nil {
		t.Fatalf("binary build cache: %v", v1BinErr)
	}
	registerBinSweep(t, v1BinDir)
	return v1BinDir
}

// buildTSPf drops NODE_ENV: under production, npm leaves out the devDependencies the bundler is.
func buildTSPf(root, out string) error {
	node, err := exec.LookPath("node")
	if err != nil {
		return fmt.Errorf("build the TS pf: node is not on PATH: %w", err)
	}
	if _, err := os.Stat(filepath.Join(root, "node_modules", "esbuild")); err != nil {
		return fmt.Errorf("build the TS pf: the root workspaces' dependencies are not installed (run `npm ci` at %s first): %w", root, err)
	}
	cmd := exec.Command(node, filepath.Join(root, "apps", "pf", "scripts", "build.mjs"), "--outfile", out, "--shebang", node)
	cmd.Dir = root
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "NODE_ENV=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	if b, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("build the TS pf (apps/pf/scripts/build.mjs): %v: %s", err, b)
	}
	return nil
}

// placeUnderTest symlinks a script or a node entry, so its relative imports still resolve; only pf may be one (mayLink).
func placeUnderTest(src, dst string, mayLink bool) error {
	abs, err := filepath.Abs(src)
	if err != nil {
		return err
	}
	head := make([]byte, 4)
	f, err := os.Open(abs)
	if err != nil {
		return err
	}
	n, _ := io.ReadFull(f, head)
	f.Close()
	if n == 4 && string(head) == "\x7fELF" || !mayLink {
		return linkOrCopy(abs, dst)
	}
	return os.Symlink(abs, dst)
}

func linkOrCopy(src, dst string) error {
	if os.Link(src, dst) == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, fi.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

const v1Project = "e2e"

type v1Install struct {
	t        *testing.T
	binDir   string
	root     string
	dataDir  string // aihub data dir (bare repos under dataDir/git)
	url      string
	port     int
	adminKey string
	aihubLog string
	aihubCmd *exec.Cmd
	// Closed by aihubCmd's one waiter goroutine (startAihubProc).
	aihubExited <-chan struct{}
	client      *aihubclient.Client
	planDir     string
	pfPath      string
	fakepiPath  string

	// vehicleMaxRework, when set, replaces the vehicle lane's max_rework (2), too small for a ladder of several rewinds.
	vehicleMaxRework int
	// keepWrap keeps the lanes' wrap step, which workflowsPath strips by default.
	keepWrap   bool
	strippedWF string
	// withoutLane leaves one lane out of the next workflows copy; reset strippedWF when setting it mid-scenario.
	withoutLane string

	// wis are the work items whose processes sweepOrphans kills and asserts gone.
	wis []string

	// daemons are asked by settleClose whether a finished work item's close has drained.
	dmu     sync.Mutex
	daemons []*v1Daemon
}

func newV1Install(t *testing.T) *v1Install {
	return newV1InstallRepos(t, nil)
}

// taskRemote is a local git repo with one commit on main, cloned over file://.
type taskRemote struct {
	dir  string
	url  string
	head string
}

func newTaskRemote(t *testing.T) taskRemote {
	t.Helper()
	dir := t.TempDir()
	gitRun(t, dir, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "hello.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-m", "init")
	head := strings.TrimSpace(gitRun(t, dir, "rev-parse", "HEAD"))
	return taskRemote{dir: dir, url: "file://" + dir, head: head}
}

func newV1InstallTaskRepo(t *testing.T) (*v1Install, taskRemote) {
	t.Helper()
	remote := newTaskRemote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo-src", URL: remote.url}})
	return inst, remote
}

func newV1InstallRepos(t *testing.T, repos []api.ProjectRepo) *v1Install {
	t.Helper()
	repos = leaseableProjectRepos(t, repos)
	bins := v1Bins(t)
	inst := &v1Install{
		t:          t,
		binDir:     bins,
		root:       v1Root(t),
		dataDir:    t.TempDir(),
		aihubLog:   filepath.Join(t.TempDir(), "aihub.log"),
		planDir:    t.TempDir(),
		pfPath:     filepath.Join(bins, "pf"),
		fakepiPath: filepath.Join(bins, "fakepi"),
	}
	// Registered first: cleanups run last in, first out, so the sweep sees the state after every daemon teardown.
	t.Cleanup(func() { inst.sweepOrphans() })

	logf, err := os.Create(inst.aihubLog)
	if err != nil {
		t.Fatal(err)
	}
	// Another test process can take the probed port before the aihub binds it: retry on a fresh port and data dir.
	for attempt := 1; ; attempt++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		inst.port = ln.Addr().(*net.TCPAddr).Port
		ln.Close()
		inst.url = "http://127.0.0.1:" + strconv.Itoa(inst.port)
		cmd := aihubCommand(bins, inst.dataDir, "127.0.0.1:"+strconv.Itoa(inst.port))
		cmd.Stdout, cmd.Stderr = logf, logf
		inst.startAihubProc(t, cmd, logf)
		if inst.waitHTTP(t) {
			break
		}
		if attempt == 5 {
			t.Fatalf("aihub lost its port %d times in a row:\n%s", attempt, v1ReadString(inst.aihubLog))
		}
		if err := os.RemoveAll(inst.dataDir); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(inst.dataDir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	inst.adminKey = v1HarvestBootstrapKey(t, inst.dataDir, inst.aihubLog)
	inst.client = aihubclient.New(inst.url, inst.adminKey)
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{
		Name: v1Project, Description: "v1 e2e scratch project", Repos: repos,
	}); err != nil {
		t.Fatalf("create project: %v", err)
	}
	return inst
}

// leaseableProjectRepos gives a local origin a forge-shaped URL, which the lease server can normalize, and maps it back to
// the local repository with a `url.<local>.insteadOf` line in the test HOME. A URL that already normalizes is kept.
func leaseableProjectRepos(t *testing.T, repos []api.ProjectRepo) []api.ProjectRepo {
	t.Helper()
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatalf("test HOME: %v", err)
	}
	cfgPath := filepath.Join(home, ".gitconfig")
	out := make([]api.ProjectRepo, 0, len(repos))
	var add strings.Builder
	for _, r := range repos {
		local := strings.TrimSpace(r.URL)
		abs := strings.TrimPrefix(local, "file://")
		if !strings.HasPrefix(local, "file://") && !strings.HasPrefix(local, "/") {
			out = append(out, r)
			continue
		}
		sum := sha256.Sum256([]byte(filepath.Dir(abs)))
		host := fmt.Sprintf("https://forge.invalid/%s/", hex.EncodeToString(sum[:6]))
		dir := filepath.Dir(abs) + "/"
		add.WriteString(fmt.Sprintf("[url \"file://%s\"]\n\tinsteadOf = %s\n", dir, host))
		out = append(out, api.ProjectRepo{Name: r.Name, URL: host + filepath.Base(abs)})
	}
	if add.Len() > 0 {
		f, err := os.OpenFile(cfgPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			t.Fatalf("write git config: %v", err)
		}
		if _, err := f.WriteString(add.String()); err != nil {
			f.Close()
			t.Fatalf("write git config: %v", err)
		}
		if err := f.Close(); err != nil {
			t.Fatalf("write git config: %v", err)
		}
	}
	return out
}

// SIGTERM comes first: the server's graceful path also flushes the instrumented-coverage data.
func (u *v1Install) startAihubProc(t *testing.T, cmd *exec.Cmd, logf *os.File) {
	t.Helper()
	ownGroup(cmd)
	if err := cmd.Start(); err != nil {
		logf.Close()
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	u.aihubCmd, u.aihubExited = cmd, exited
	t.Cleanup(func() {
		stopGroup(cmd, exited, 5*time.Second)
		logf.Close()
	})
}

// waitHTTP waits until this install's own process listens, not until something answers there: another test process's aihub
// may hold the probed port. False means the process exited first.
func (u *v1Install) waitHTTP(t *testing.T) bool {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		if v1ListensOn(u.aihubCmd.Process.Pid, u.port) {
			return true
		}
		select {
		case <-u.aihubExited:
			return false
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("aihub never came up on %d:\n%s", u.port, v1ReadString(u.aihubLog))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// /proc/<pid>/net/tcp lists every socket of the network namespace, so one of pid's fds must be the listening inode.
func v1ListensOn(pid, port int) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/net/tcp", pid))
	if err != nil {
		return false
	}
	local, inode := fmt.Sprintf("0100007F:%04X", port), ""
	for _, line := range strings.Split(string(raw), "\n") {
		// sl local_address rem_address st ... inode (field 9); st 0A = LISTEN
		if f := strings.Fields(line); len(f) > 9 && f[1] == local && f[3] == "0A" {
			inode = f[9]
			break
		}
	}
	if inode == "" {
		return false
	}
	ents, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
	if err != nil {
		return false
	}
	for _, e := range ents {
		if tgt, _ := os.Readlink(fmt.Sprintf("/proc/%d/fd/%s", pid, e.Name())); tgt == "socket:["+inode+"]" {
			return true
		}
	}
	return false
}

// v1HarvestBootstrapKey also pins that the key never reaches the log.
func v1HarvestBootstrapKey(t *testing.T, dataDir, logPath string) string {
	t.Helper()
	keyPath := filepath.Join(dataDir, "bootstrap-admin.key")
	deadline := time.Now().Add(5 * time.Second)
	for {
		raw, err := os.ReadFile(keyPath)
		if key := strings.TrimSpace(string(raw)); err == nil && key != "" {
			if fi, err := os.Stat(keyPath); err != nil || fi.Mode().Perm() != 0o600 {
				t.Fatalf("bootstrap key file mode = %v (%v), want 0600", fi.Mode().Perm(), err)
			}
			// the log line naming the file is written right after it
			for !strings.Contains(v1ReadString(logPath), "bootstrap-admin.key") && time.Now().Before(deadline) {
				time.Sleep(20 * time.Millisecond)
			}
			if log := v1ReadString(logPath); strings.Contains(log, key) {
				t.Fatalf("the bootstrap admin key leaked into the aihub log:\n%s", log)
			} else if !strings.Contains(log, keyPath) {
				t.Fatalf("the aihub log does not name the bootstrap key file %s:\n%s", keyPath, log)
			}
			return key
		}
		if time.Now().After(deadline) {
			t.Fatalf("no bootstrap admin key at %s; aihub log:\n%s", keyPath, v1ReadString(logPath))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func v1ReadString(p string) string {
	raw, _ := os.ReadFile(p)
	return string(raw)
}

func (u *v1Install) stopAihub() {
	if u.aihubCmd == nil || u.aihubCmd.Process == nil {
		return
	}
	stopGroup(u.aihubCmd, u.aihubExited, 15*time.Second)
	u.aihubCmd, u.aihubExited = nil, nil
}

func (u *v1Install) restartAihub() {
	u.t.Helper()
	if u.aihubCmd != nil && u.aihubCmd.Process != nil {
		u.t.Fatal("restartAihub: aihub still running; stopAihub first")
	}
	logf, err := os.OpenFile(u.aihubLog, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
	if err != nil {
		u.t.Fatal(err)
	}
	cmd := aihubCommand(u.binDir, u.dataDir, "127.0.0.1:"+strconv.Itoa(u.port))
	cmd.Stdout, cmd.Stderr = logf, logf
	u.startAihubProc(u.t, cmd, logf)
	if !u.waitHTTP(u.t) {
		u.t.Fatalf("the restarted aihub could not bind its port %d again (another process took it during the outage):\n%s", u.port, v1ReadString(u.aihubLog))
	}
}

// Explicitly empty config keeps independent CLI probes off the station's file.
func hermeticConfigPath(t *testing.T) string {
	t.Helper()
	return fixtureConfig(t, "", nil, nil, nil)
}

func mappingConfigPath(t *testing.T, ws string, projects []string) string {
	t.Helper()
	return w113ConfigFile(t, "", "http://127.0.0.1:1", "", "", []w113WS{{key: ws, projects: projects}})
}

// pf must succeed; pfExit takes the wanted exit code, a negative one meaning success.
func (u *v1Install) pf(t *testing.T, args ...string) string {
	t.Helper()
	return u.pfExit(t, -1, "", args...)
}

func (u *v1Install) pfExit(t *testing.T, wantExit int, sock string, args ...string) string {
	t.Helper()
	stdout, stderr, code := runPf(t, pfCommand(t, u, u.adminKey, sock, args...))
	if wantExit < 0 && code != 0 {
		t.Fatalf("pf %v: exit %d (stdout %q stderr %q)", args, code, stdout, stderr)
	}
	if wantExit >= 0 && code != wantExit {
		t.Fatalf("pf %v: exit %d, want %d (stdout %q stderr %q)", args, code, wantExit, stdout, stderr)
	}
	return stdout
}

// vehicleLane is the fixture lane of the lane-independent scenarios (writeVehicle): `fix`, then the `review` gate, whose fail
// rewinds to fix.
const vehicleLane = "vehicle"

// Auto-pull skips a ticket that lists no criterion or carries no analysis.
const v1AcceptanceContent = "## Acceptance\n\n- AC1 the scenario's ticket runs — carried by build\n\n## 分析\n\n- fixture\n"

// newWI files a vehicleLane ticket; resumeActions, when non-nil, script its agent's resume dispatches.
func (u *v1Install) newWI(t *testing.T, goal string, actions, resumeActions []map[string]any) string {
	t.Helper()
	return u.newWIContent(t, goal, v1AcceptanceContent, actions, resumeActions)
}

func (u *v1Install) newWIContent(t *testing.T, goal, content string, actions, resumeActions []map[string]any) string {
	t.Helper()
	raw, err := u.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    v1Project,
		Goal:       goal,
		Content:    strPtr(content),
		BundleName: strPtr(vehicleLane),
		Attrs:      nil,
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, u.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	u.setPlanFull(t, wi.ID, actions, resumeActions)
	u.trackWI(wi.ID)
	return wi.ID
}

// handOver moves a raw-created ticket on a lane from draft to ready, as `pf file create --bundle` does: AIHub files draft and
// claims ready only.
func handOver(t *testing.T, c *aihubclient.Client, raw json.RawMessage) json.RawMessage {
	t.Helper()
	var wi struct {
		ID         string  `json:"id"`
		Status     string  `json:"status"`
		BundleName *string `json:"bundle_name"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("hand over: the create answer %s: %v", raw, err)
	}
	if wi.Status != "draft" || wi.BundleName == nil || *wi.BundleName == "" {
		return raw
	}
	moved, err := c.TransitionWorkItem(wi.ID, api.TransitionRequest{From: "draft", To: "ready"})
	if err != nil {
		t.Fatalf("hand over %s to ready: %v", wi.ID, err)
	}
	return moved
}

// awaitOwner moves a draft to needs_owner, where a passed plan review leaves it and `pf submit` takes it from.
func awaitOwner(t *testing.T, inst *v1Install, wi string) {
	t.Helper()
	if inst.wiStatus(t, wi) != "draft" {
		return
	}
	if _, err := inst.client.TransitionWorkItem(wi, api.TransitionRequest{From: "draft", To: "needs_owner"}); err != nil {
		t.Fatalf("move %s to needs_owner: %v", wi, err)
	}
}

// confirmRelease files req the one way AIHub binds the release lane: unbound, to needs_owner, then the lane and ready in one
// PATCH with an admin's key.
func confirmRelease(t *testing.T, c *aihubclient.Client, req aihubclient.CreateWorkItemRequest) json.RawMessage {
	t.Helper()
	req.BundleName = nil
	raw, err := c.CreateWorkItem(req)
	if err != nil {
		t.Fatalf("create the version ticket: %v", err)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("create the version ticket answer: %v (%s)", err, raw)
	}
	if _, err := c.TransitionWorkItem(wi.ID, api.TransitionRequest{From: "draft", To: "needs_owner"}); err != nil {
		t.Fatalf("the version ticket to needs_owner: %v", err)
	}
	confirmed, err := c.PatchWorkItem(wi.ID, map[string]any{
		"bundle_name": "release", "transition": map[string]any{"from": "needs_owner", "to": "ready"}})
	if err != nil {
		t.Fatalf("confirm the release: %v", err)
	}
	return confirmed
}

func (u *v1Install) setPlan(t *testing.T, wi string, actions []map[string]any) {
	t.Helper()
	u.setPlanFull(t, wi, actions, nil)
}

func (u *v1Install) setPlanFull(t *testing.T, wi string, actions, resumeActions []map[string]any) {
	t.Helper()
	if actions == nil {
		actions = []map[string]any{}
	}
	body := map[string]any{"actions": actions}
	if resumeActions != nil {
		body["resume_actions"] = resumeActions
	}
	blob, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(u.planDir, wi+".json"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (u *v1Install) wiStatus(t *testing.T, wi string) string {
	t.Helper()
	item, err := u.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get work item %s: %v", wi, err)
	}
	return item.Status
}

// wiSession is the public session block the server sends beside api.WorkItem's fields; it never carries the secret.
type wiSession struct {
	Fingerprint string `json:"session_fingerprint"`
	Machine     string `json:"session_machine"`
	StartedAt   string `json:"session_started_at"`
	CleanPause  bool   `json:"clean_pause"`
}

func (u *v1Install) sessionOf(t *testing.T, wi string) wiSession {
	t.Helper()
	raw, err := u.client.GetWorkItemRaw(wi)
	if err != nil {
		t.Fatalf("get work item (raw) %s: %v", wi, err)
	}
	var view struct {
		wiSession
	}
	if err := json.Unmarshal(raw, &view); err != nil {
		t.Fatalf("work item view undecodable: %v (%s)", err, raw)
	}
	return view.wiSession
}

// sessionClaimReq carries a random secret: callers only look at the refusal.
func sessionClaimReq(wi string) api.SessionClaimRequest {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return api.SessionClaimRequest{
		WorkItemID: wi,
		SessionID:  hex.EncodeToString(b),
		MachineID:  "m-e2e-probe",
	}
}

// apiReason answers the server's refusal tag (ALREADY_HELD, NOT_CLAIMABLE), which the client's *api.Error keeps in Extra.
func apiReason(t *testing.T, err error) string {
	t.Helper()
	if err == nil {
		t.Fatal("apiReason: nil error")
	}
	ae, ok := err.(*api.Error)
	if !ok {
		t.Fatalf("error is not a typed *api.Error: %v", err)
	}
	var r struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(ae.Extra, &r)
	return r.Reason
}

func refuseClaim(t *testing.T, inst *v1Install, wi, wantReason string) {
	t.Helper()
	_, err := inst.client.SessionClaim(sessionClaimReq(wi))
	if err == nil {
		t.Fatalf("claim of %s was accepted, want the typed %s refusal", wi, wantReason)
	}
	ae, ok := err.(*api.Error)
	if !ok || ae.Code != api.ErrCoreConflict {
		t.Fatalf("claim refusal of %s wrong: %v (want %s)", wi, err, api.ErrCoreConflict)
	}
	if got := apiReason(t, err); got != wantReason {
		t.Fatalf("claim refusal of %s reason %q, want %q (%v)", wi, got, wantReason, err)
	}
}

func strPtr(s string) *string { return &s }

type v1Daemon struct {
	hostProc
	inst       *v1Install
	launchedAt time.Time // just before cmd.Start: this process's events come after it
	workspace  string
	machineID  string
	apiKey     string // optional dedicated aihub key (optAPIKey); "" = bootstrap admin key
	extraEnv   []string
	extraArgs  []string // extra `pf daemon` flags appended to the argv
	config     string
	hostConfig map[string]any
	hostChain  []string
	// up: the daemon answered a status read since this launch (waitUp).
	up             bool
	serverURL      string
	autoStart      bool
	entry          engineHost // the station this daemon runs instead of the run's underTest (optEntry)
	sessionFixture bool
}

type daemonOpt func(*v1Daemon)

func optMachineID(id string) daemonOpt {
	return func(d *v1Daemon) { d.machineID = id }
}

// optEnv adds environment entries to the daemon, e.g. a PATH with a fake gh first.
func optEnv(kv ...string) daemonOpt {
	return func(d *v1Daemon) { d.extraEnv = append(d.extraEnv, kv...) }
}

func optAPIKey(key string) daemonOpt {
	return func(d *v1Daemon) { d.apiKey = key }
}

func optHostConfig(fields map[string]any) daemonOpt {
	return func(d *v1Daemon) {
		if d.hostConfig == nil {
			d.hostConfig = map[string]any{}
		}
		maps.Copy(d.hostConfig, fields)
	}
}

// Shipped lanes name no models; pin candidates only where dispatch needs them.
func optHostChain(candidates ...string) daemonOpt {
	if len(candidates) == 0 {
		candidates = fixtureHostChain
	}
	return func(d *v1Daemon) { d.hostChain = append(d.hostChain, candidates...) }
}

// Three models, so that a model-class failure has somewhere to switch to.
var fixtureHostChain = []string{"pi:fixture-gateway/model-a", "pi:fixture-gateway/model-b", "pi:fixture-gateway/model-c"}

// A zero duration leaves that bound at the production default.
type supBounds struct {
	silence, tool, stepTimeout, stall, modelErrorGrace time.Duration
}

// optSupervision uses the daemon's own flags, as an operator does, so the whole chain behind them is under test.
func optSupervision(b supBounds) daemonOpt {
	return func(d *v1Daemon) {
		for _, f := range []struct {
			name string
			val  time.Duration
		}{
			{"--silence-window", b.silence},
			{"--tool-window", b.tool},
			{"--step-timeout", b.stepTimeout},
			{"--stall-window", b.stall},
			{"--model-error-grace", b.modelErrorGrace},
		} {
			if f.val > 0 {
				d.extraArgs = append(d.extraArgs, f.name, f.val.String())
			}
		}
	}
}

func optAuto() daemonOpt {
	return func(d *v1Daemon) { d.autoStart = true }
}

// optEntry runs this daemon on the given station whatever ENGINE_UNDER_TEST says.
func optEntry(h engineHost) daemonOpt {
	return func(d *v1Daemon) { d.entry = h }
}

func (d *v1Daemon) host() engineHost {
	if d.entry != nil {
		return d.entry
	}
	return underTest
}

// optServerURL puts a proxy in front of the AIHub API; git traffic stays direct (launch).
func optServerURL(url string) daemonOpt {
	return func(d *v1Daemon) { d.serverURL = url }
}

// CLI edits and restarts must refer to the same file, not re-seed its defaults.
func (d *v1Daemon) configPath() string {
	d.t.Helper()
	if d.config != "" {
		return d.config
	}
	host := map[string]any{"socket": d.sock}
	maps.Copy(host, d.hostConfig)
	if len(d.hostChain) != 0 {
		host["default_models"] = d.hostChain
	}
	server, key := d.inst.url, d.inst.adminKey
	if d.serverURL != "" {
		server = d.serverURL
	}
	if d.apiKey != "" {
		key = d.apiKey
	}
	hub := fixtureHub(server, key)
	hub["machine_id"] = d.machineID
	project := map[string]any{"hub": "default"}
	d.config = fixtureConfig(d.t, "", host, map[string]map[string]any{"default": hub},
		map[string]map[string]any{d.workspace: {"project": map[string]any{v1Project: project}}})
	if d.autoStart {
		fixtureProjectSettings(d.t, d.config, v1Project, map[string]any{"butler": map[string]any{"auto_run": true}})
	}
	return d.config
}

// shortTmp exists because a unix socket path is limited to 107 bytes on Linux, which t.TempDir() can exceed. It is removed
// after the cleanups registered later, so after the daemon that binds a socket in it has stopped.
func shortTmp(t *testing.T, prefix string) string {
	d, err := os.MkdirTemp("", prefix)
	if err != nil {
		t.Fatalf("shortTmp: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

func newV1Daemon(t *testing.T, inst *v1Install, opts ...daemonOpt) *v1Daemon {
	t.Helper()
	sockBase := shortTmp(t, "pfv1sock")
	sock := filepath.Join(sockBase, "d.sock")
	dataDir := t.TempDir()
	workspace := t.TempDir()
	d := &v1Daemon{
		hostProc:  hostProc{t: t, sock: sock, dataDir: dataDir, logPath: filepath.Join(t.TempDir(), "daemon.log")},
		inst:      inst,
		workspace: workspace,
		machineID: "m-e2e",
	}
	for _, o := range opts {
		o(d)
	}
	t.Cleanup(func() { d.stop() })
	return d
}

func (d *v1Daemon) start() {
	d.t.Helper()
	d.launch()
	d.waitUp()
}

func (d *v1Daemon) launch() {
	d.t.Helper()
	args := d.flags(d.inst.fakepiPath, d.inst.workflowsPath(), "--machine-id", d.machineID, "--config", d.configPath())
	// A held API request must not block Git traffic to the install.
	if d.serverURL != "" {
		args = append(args, "--git-remote-base", d.inst.url+"/git")
	}
	args = append(args, d.extraArgs...)
	cmd := d.host().command(d.inst.pfPath, args)
	cmd.Env = append(append(os.Environ(), "FAKEPI_PLANS="+d.inst.planDir), hostGitIdentity...)
	for _, kv := range d.extraEnv {
		if strings.HasPrefix(kv, "__PFV1_MODE__=") {
			continue
		}
		cmd.Env = append(cmd.Env, kv)
	}
	cmd.Dir = d.dataDir
	d.launchedAt = time.Now()
	d.spawn(d.host(), cmd)
	if d.inst != nil {
		d.inst.dmu.Lock()
		d.inst.daemons = append(d.inst.daemons, d)
		d.inst.dmu.Unlock()
	}
	t := d.t
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("daemon log tail (%s):\n%s", d.logPath, d.logTail())
			t.Logf("daemon events tail:\n%s", eventsTail(v1CellStateDir(d.dataDir)))
		}
	})
}

// waitUp waits for an answered status read: a bare dial can succeed before startup recovery has finished, and a test that
// then seeds the data dir would race it.
func (d *v1Daemon) waitUp() {
	d.t.Helper()
	d.awaitUp(20 * time.Second)
	d.up = true
}

// awaitAnsweredFace: a probe's own timeout bounds one read; deadline is the readiness bound.
func awaitAnsweredFace(sock string, deadline time.Time, exit <-chan error) (answered, exited bool, werr error) {
	for {
		if _, err := engineStatusRaw(sock, 5*time.Second); err == nil {
			return true, false, nil
		}
		select {
		case werr := <-exit:
			return false, true, werr
		default:
		}
		if time.Now().After(deadline) {
			return false, false, nil
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func gitDescendants(pid int) []int {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	parent, comm := map[int]int{}, map[int]string{}
	for _, e := range ents {
		n, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		raw, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		// pid (comm) state ppid ...: comm may contain spaces/parens
		str := string(raw)
		lp, rp := strings.IndexByte(str, '('), strings.LastIndexByte(str, ')')
		if lp < 0 || rp < lp {
			continue
		}
		f := strings.Fields(str[rp+1:])
		if len(f) < 2 {
			continue
		}
		pp, _ := strconv.Atoi(f[1])
		parent[n], comm[n] = pp, str[lp+1:rp]
	}
	var out []int
	var walk func(p int)
	walk = func(p int) {
		for n, pp := range parent {
			if pp == p {
				if strings.HasPrefix(comm[n], "git") {
					out = append(out, n)
				}
				walk(n)
			}
		}
	}
	walk(pid)
	return out
}

// waitPIDsGone never fails the test.
func waitPIDsGone(pids []int, bound time.Duration) {
	deadline := time.Now().Add(bound)
	for _, p := range pids {
		for time.Now().Before(deadline) {
			if _, err := os.Stat("/proc/" + strconv.Itoa(p)); err != nil {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
	}
}

// exitedWithin consumes the exit: a later stop() is a no-op.
func (d *v1Daemon) exitedWithin(bound time.Duration) bool {
	if d.cmd == nil || d.cmd.Process == nil {
		return true // already collected (e.g. by a previous call)
	}
	select {
	case <-d.exit:
		d.cmd = nil
		return true
	case <-time.After(bound):
		return false
	}
}

func (d *v1Daemon) pf(t *testing.T, args ...string) string {
	t.Helper()
	return d.inst.pfExit(t, -1, d.sock, args...)
}

// The status probe must use the published CLI surface.
func (d *v1Daemon) status(t *testing.T) pfstatus.StatusResponse {
	t.Helper()
	if !d.up {
		t.Fatal("daemon not started")
	}
	st, _, err := engineStatus(d.sock)
	if err != nil {
		t.Fatalf("daemon status: %v (log tail: %s)", err, d.logTail())
	}
	return *st
}

func (d *v1Daemon) watchOf(wi string) (*protocol.WatchSnapshot, error) {
	raw, err := engineWatch(d.sock, wi)
	if err != nil {
		return nil, err
	}
	var snap protocol.WatchSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return nil, fmt.Errorf("watch snapshot undecodable: %v (%s)", err, raw)
	}
	return &snap, nil
}

func (d *v1Daemon) watch(t *testing.T, wi string) *protocol.WatchSnapshot {
	t.Helper()
	snap, err := d.watchOf(wi)
	if err != nil {
		t.Fatalf("watch %s: %v (log tail: %s)", wi, err, d.logTail())
	}
	if snap.Execution == nil {
		t.Fatalf("watch %s: no execution in %+v (log tail: %s)", wi, snap, d.logTail())
	}
	return snap
}

func (d *v1Daemon) capsuleDir(wi string) string {
	return filepath.Join(d.workspace, "capsules", wiPathName(d.t, d.inst, wi))
}

func asideScenes(t *testing.T, capsule string) []string {
	t.Helper()
	scenes, err := filepath.Glob(capsule + ".quarantined.*")
	if err != nil {
		t.Fatal(err)
	}
	return scenes
}

// wiPathName is wi's capsule directory and delivery branch name, "<project>-<seq>".
func wiPathName(t *testing.T, inst *v1Install, wi string) string {
	t.Helper()
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get work item %s: %v", wi, err)
	}
	return naming.PathName(item.Slug, item.ID)
}

// wiSlug is wi's "<project>#<seq>", the name the human faces show.
func wiSlug(t *testing.T, inst *v1Install, wi string) string {
	t.Helper()
	item, err := inst.client.GetWorkItem(wi)
	if err != nil || item.Slug == "" {
		t.Fatalf("get work item %s slug: %+v %v", wi, item, err)
	}
	return item.Slug
}

func eventsRaw(t *testing.T, dataDir string) string {
	t.Helper()
	dir := filepath.Join(v1CellStateDir(dataDir), "events")
	des, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatalf("events dir: %v", err)
	}
	var b strings.Builder
	for _, de := range des {
		raw, err := os.ReadFile(filepath.Join(dir, de.Name()))
		if err != nil {
			t.Fatalf("events file: %v", err)
		}
		b.Write(raw)
	}
	return b.String()
}

func (d *v1Daemon) eventsOf(t *testing.T, wi string) []protocol.EventEntry {
	t.Helper()
	raw := eventsRaw(t, d.dataDir)
	var out []protocol.EventEntry
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var e protocol.EventEntry
		if json.Unmarshal([]byte(line), &e) == nil && (e.WI == wi || e.WI == "") {
			if e.WI == wi {
				out = append(out, e)
			}
		}
	}
	return out
}

// eventsTail is for a failed scenario's log: a timed-out wait names what it waited for, the events what happened instead.
func eventsTail(dataDir string) string {
	dir := filepath.Join(dataDir, "events")
	des, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Sprintf("(no events: %v)", err)
	}
	var b strings.Builder
	for _, de := range des {
		if raw, err := os.ReadFile(filepath.Join(dir, de.Name())); err == nil {
			b.Write(raw)
		}
	}
	out := b.String()
	if len(out) > 8192 {
		out = out[len(out)-8192:]
	}
	return out
}

func (d *v1Daemon) eventKinds(t *testing.T, wi string) []string {
	t.Helper()
	var kinds []string
	for _, e := range d.eventsOf(t, wi) {
		kinds = append(kinds, e.Kind)
	}
	return kinds
}

func waitUntil(t *testing.T, bound time.Duration, desc string, cond func() bool) {
	t.Helper()
	waitDeadline(t, bound, func() string { return desc }, cond)
}

// waitDeadline builds the failure text at the deadline: a description that samples live state must report the state then, not
// the one before the first poll.
func waitDeadline(t *testing.T, bound time.Duration, desc func() string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timeout (%v): %s", bound, desc())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (u *v1Install) waitWIStatus(t *testing.T, wi, status string, bound time.Duration) {
	t.Helper()
	waitDeadline(t, bound,
		func() string {
			return fmt.Sprintf("work item %s never reached status %q (now %q)", wi, status, u.wiStatus(t, wi))
		},
		func() bool { return u.wiStatus(t, wi) == status })
	if status == "done" {
		// The server-side wrap lands before the daemon's own terminal close has drained; returning now would race the teardown
		// of the aihub data dir.
		u.settleClose(wi)
	}
}

// settleClose waits, without ever failing the scenario, until every started daemon has drained wi's terminal close.
func (u *v1Install) settleClose(wi string) {
	u.dmu.Lock()
	ds := append([]*v1Daemon(nil), u.daemons...)
	u.dmu.Unlock()
	for _, d := range ds {
		d.settleClose(wi)
	}
}

func (d *v1Daemon) settleClose(wi string) {
	if d.cmd == nil || !d.up {
		return
	}
	held := func() bool {
		st, _, err := engineStatus(d.sock)
		if err != nil {
			return false // daemon gone: nothing left to drain
		}
		for _, j := range st.Jobs {
			if j.WorkItemID == wi {
				return true
			}
		}
		return false
	}
	deadline := time.Now().Add(12 * time.Second)
	for held() && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	// A monitor that started must also have written job_stopped, its last act. One that started before this launch died with a
	// previous process and never writes it.
	stopped := func() bool {
		started, stopped := false, false
		for _, e := range d.eventsOf(d.t, wi) {
			if at, err := time.Parse(time.RFC3339Nano, e.At); err == nil && at.Before(d.launchedAt) {
				continue
			}
			switch e.Kind {
			case "job_started":
				started, stopped = true, false
			case "job_stopped":
				stopped = true
			}
		}
		return !started || stopped
	}
	deadline = time.Now().Add(6 * time.Second)
	for !stopped() && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
}

func (u *v1Install) bareRepo(wi string) string {
	return filepath.Join(u.dataDir, "git", wi+".git")
}

func gitRun(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=pf-e2e", "GIT_AUTHOR_EMAIL=pf-e2e@invalid",
		"GIT_COMMITTER_NAME=pf-e2e", "GIT_COMMITTER_EMAIL=pf-e2e@invalid",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v (dir %s): %v: %s", args, dir, err, out)
	}
	return string(out)
}

func (u *v1Install) bareCommitCount(t *testing.T, wi string) int {
	t.Helper()
	if _, err := os.Stat(filepath.Join(u.bareRepo(wi), "HEAD")); err != nil {
		return 0
	}
	cmd := exec.Command("git", "--git-dir", u.bareRepo(wi), "rev-list", "--count", "main")
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err != nil {
		if strings.Contains(string(out), "ambiguous argument") ||
			strings.Contains(string(out), "unknown revision") {
			return 0 // unborn branch: the chain has not started yet
		}
		t.Fatalf("rev-list count: %v: %s", err, out)
	}
	n, perr := strconv.Atoi(strings.TrimSpace(string(out)))
	if perr != nil {
		t.Fatalf("rev-list count %q: %v", out, perr)
	}
	return n
}

func (u *v1Install) waitBareCommits(t *testing.T, wi string, n int, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, fmt.Sprintf("bare repo of %s never reached %d commits (has %d)", wi, n, u.bareCommitCount(t, wi)),
		func() bool { return u.bareCommitCount(t, wi) >= n })
}

// capsuleCommitCount is the local chain's length: a failed push leaves its commit there, and the server-side repo must
// reach it once the aihub is back.
func capsuleCommitCount(t *testing.T, dataDir, wi string) int {
	t.Helper()
	gitDir := filepath.Join(v1CellStateDir(dataDir), "git", wi+".git")
	if _, err := os.Stat(filepath.Join(gitDir, "HEAD")); err != nil {
		return 0
	}
	cmd := exec.Command("git", "--git-dir", gitDir, "rev-list", "--count", "main")
	cmd.Env = os.Environ()
	out, err := cmd.CombinedOutput()
	if err != nil {
		if strings.Contains(string(out), "ambiguous argument") ||
			strings.Contains(string(out), "unknown revision") {
			return 0 // unborn branch: the chain has not started yet
		}
		t.Fatalf("capsule rev-list count: %v: %s", err, out)
	}
	n, perr := strconv.Atoi(strings.TrimSpace(string(out)))
	if perr != nil {
		t.Fatalf("capsule rev-list count %q: %v", out, perr)
	}
	return n
}

func (u *v1Install) bareHasPath(t *testing.T, wi, path string) bool {
	t.Helper()
	if u.bareCommitCount(t, wi) == 0 {
		return false
	}
	out, err := func() (string, error) {
		cmd := exec.Command("git", "--git-dir", u.bareRepo(wi), "ls-tree", "--name-only", "-r", "main", path)
		cmd.Env = os.Environ()
		b, err := cmd.CombinedOutput()
		return string(b), err
	}()
	if err != nil {
		t.Fatalf("ls-tree: %v: %s", err, out)
	}
	return strings.TrimSpace(string(out)) != ""
}

func (u *v1Install) bareFileAtMain(t *testing.T, wi, path string) string {
	t.Helper()
	return gitRun(t, u.bareRepo(wi), "show", "main:"+path)
}

// butlerJournal lies under FAKEPI_PLANS: the butler's cwd is the workspace root, which must get no logs directory.
func butlerJournal(t *testing.T, d *v1Daemon) []map[string]any {
	t.Helper()
	plans := d.inst.planDir
	for _, kv := range d.extraEnv {
		if v, ok := strings.CutPrefix(kv, "FAKEPI_PLANS="); ok {
			plans = v
		}
	}
	return fakeJournal(t, plans)
}

func fakeJournal(t *testing.T, capsuleDir string) []map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capsuleDir, "logs", "fakepi.jsonl"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatalf("fakepi journal: %v", err)
	}
	var out []map[string]any
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var m map[string]any
		if json.Unmarshal([]byte(line), &m) == nil {
			out = append(out, m)
		}
	}
	return out
}

// orphanPIDs works because every derived agent is born with PF_WI_ID=<wi> in its environment.
func orphanPIDs(wi string) []int {
	marker := "PF_WI_ID=" + wi
	var out []int
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	self := os.Getpid()
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == self {
			continue
		}
		raw, err := os.ReadFile("/proc/" + e.Name() + "/environ")
		if err != nil {
			continue
		}
		for _, kv := range strings.Split(string(raw), "\x00") {
			if kv == marker {
				out = append(out, pid)
				break
			}
		}
	}
	return out
}

// killOrphans is for crash scenarios, which leave a dead daemon's agents alive on purpose.
func killOrphans(wi string) {
	for _, pid := range orphanPIDs(wi) {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

// trackWI adds a ticket filed through the raw client to sweepOrphans' set; newWI does so itself.
func (u *v1Install) trackWI(wi string) {
	for _, w := range u.wis {
		if w == wi {
			return
		}
	}
	u.wis = append(u.wis, wi)
}

// sweepOrphans kills every live process that still carries one of the scenario's PF_WI_ID markers, then fails the test with
// the pids of any that survive. A killed process takes a moment to leave /proc, hence the poll.
func (u *v1Install) sweepOrphans() {
	t := u.t
	if len(u.wis) == 0 {
		return
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		for _, wi := range u.wis {
			killOrphans(wi)
		}
		var leaks []string
		for _, wi := range u.wis {
			if pids := orphanPIDs(wi); len(pids) > 0 {
				leaks = append(leaks, fmt.Sprintf("%s: %v", wi, pids))
			}
		}
		if len(leaks) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Errorf("post-teardown orphan sweep: leaked agent processes survived the scenario's teardown (PF_WI_ID markers still live after SIGKILL): %s",
				strings.Join(leaks, "; "))
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func httpStatusOf(method, url, user, secret string) (int, http.Header, string) {
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		return -1, nil, err.Error()
	}
	if user != "" {
		req.SetBasicAuth(user, secret)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return -1, nil, err.Error()
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, resp.Header, string(body)
}

// statusQuiet answers nil on any transport hiccup: the caller's waitUntil retries.
func statusQuiet(d *v1Daemon) *pfstatus.StatusResponse {
	if !d.up {
		return nil
	}
	st, _, err := engineStatus(d.sock)
	if err != nil {
		return nil
	}
	return st
}

// holdAction is a plan action whose step keeps one tool call running until releaseHold on the same directory, then hands off.
func holdAction(step, dir string) map[string]any {
	held, rel := shellQuote(filepath.Join(dir, "held")), shellQuote(filepath.Join(dir, "release"))
	return map[string]any{"do": "envelope", "id": step, "outcome": "completed", "run": []string{
		"touch " + held + "; while [ ! -e " + rel + " ]; do sleep 0.1; done"}}
}

func waitHeld(t *testing.T, dir string, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, "the step to hold "+dir, func() bool {
		_, err := os.Stat(filepath.Join(dir, "held"))
		return err == nil
	})
}

func releaseHold(t *testing.T, dir string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "release"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

// envelopeVehicle has one action per step in order: the Nth envelope action fires for spawn N.
func envelopeVehicle() []map[string]any {
	return []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}
}

func contains(list []string, s string) bool {
	for _, e := range list {
		if e == s {
			return true
		}
	}
	return false
}

// watchSoft answers nil until the auto wave has claimed the ticket, so that a poll can retry.
func watchSoft(d *v1Daemon, wi string) *protocol.WatchSnapshot {
	if !d.up {
		return nil
	}
	snap, err := d.watchOf(wi)
	if err != nil || !snap.Known {
		return nil
	}
	return snap
}

// writePlanExtra adds top-level fields to the plan file, which each fake agent reads once, at its start.
func writePlanExtra(t *testing.T, inst *v1Install, wi string, actions, resume []map[string]any, extra map[string]any) {
	t.Helper()
	body := map[string]any{"actions": actions}
	if resume != nil {
		body["resume_actions"] = resume
	}
	for k, v := range extra {
		body[k] = v
	}
	blob, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, wi+".json"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
}

func restartSameDaemon(t *testing.T, d *v1Daemon, logName string) *v1Daemon {
	t.Helper()
	d2 := &v1Daemon{
		hostProc: hostProc{t: t, sock: d.sock, dataDir: d.dataDir, logPath: filepath.Join(t.TempDir(), logName)},
		inst:     d.inst, workspace: d.workspace,
		machineID: d.machineID, extraArgs: d.extraArgs, extraEnv: d.extraEnv, config: d.config, serverURL: d.serverURL,
	}
	if d.sessionFixture {
		d2.sessionFixture = true
		d2.entry = d.entry
		for _, kv := range sessionEnvironment(d2) {
			if !slices.Contains(d2.extraEnv, kv) {
				d2.extraEnv = append(d2.extraEnv, kv)
			}
		}
	}
	t.Cleanup(func() { d2.stop() })
	d2.start()
	return d2
}

func listWorkItems(inst *v1Install, project, status string) ([]api.WorkItem, error) {
	raw, err := inst.client.ListWorkItemsRaw(project, status, 0)
	if err != nil {
		return nil, err
	}
	var out api.ListResponse[api.WorkItem]
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

// v1BusinessCmd: without PF_DAEMON_SOCKET in the env, the front relays to the daemon the --config file names (host.socket).
func v1BusinessCmd(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	fileSock := ""
	if i := slices.Index(cmd.Args, "--config"); i >= 0 && i+1 < len(cmd.Args) {
		path := cmd.Args[i+1]
		if info, err := os.Stat(path); err == nil && info.Size() > 0 {
			// Invalid files are for the CLI itself to diagnose.
			if raw, err := fixtureCall(t, path, map[string]any{"section": "host"}); err == nil {
				var host struct{ Value struct{ Socket string } }
				if err := json.Unmarshal(raw, &host); err != nil {
					t.Fatal(err)
				}
				fileSock = host.Value.Socket
			}
		}
	}
	cmd.Env = v1BusinessEnv(t, cmd.Env, fileSock)
	cmd.Args = append(cmd.Args[:1:1], submitAllowNoAcceptance(cmd.Args[1:])...)
}

// pfGlobalValueFlags are pf's global flags that take a value.
var pfGlobalValueFlags = map[string]bool{"config": true, "server": true, "api-key": true, "socket": true, "user": true, "profile": true}

// submitAllowNoAcceptance: the scenarios submit content-less tickets to exercise the daemon, not `pf submit`'s acceptance
// precheck. The verb is the first positional after the global flags and their values.
func submitAllowNoAcceptance(args []string) []string {
	i := 0
	for i < len(args) && strings.HasPrefix(args[i], "-") && args[i] != "--" {
		if pfGlobalValueFlags[strings.TrimLeft(args[i], "-")] {
			i++ // the flag's value
		}
		i++
	}
	if i < len(args) && args[i] == "--" {
		i++
	}
	if i >= len(args) || args[i] != "submit" {
		return args
	}
	if slices.Contains(args[i+1:], "--allow-no-acceptance") {
		return args
	}
	return append(slices.Clip(args), "--allow-no-acceptance")
}

// v1BusinessEnv: the CLI refuses PF_SERVER and PF_API_KEY, as every business call goes through the daemon's /aihub proxy. An
// env that names the install's Hub that way gets a front standing in for that proxy (v1CellFront), which keeps the suites on
// the install's admin identity. The last spelling of each variable wins, as for exec.
func v1BusinessEnv(t *testing.T, env []string, fallbackSock string) []string {
	t.Helper()
	var hub, key, inner string
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		switch {
		case strings.HasPrefix(kv, "PF_SERVER="):
			hub = strings.TrimPrefix(kv, "PF_SERVER=")
		case strings.HasPrefix(kv, "PF_API_KEY="):
			key = strings.TrimPrefix(kv, "PF_API_KEY=")
		case strings.HasPrefix(kv, "PF_DAEMON_SOCKET="):
			inner = strings.TrimPrefix(kv, "PF_DAEMON_SOCKET=")
		default:
			out = append(out, kv)
		}
	}
	if hub == "" {
		if inner != "" {
			out = append(out, underTest.cliEnv(inner)...)
		}
		return out
	}
	if inner == "" {
		inner = fallbackSock
	}
	return append(out, underTest.cliEnv(underTest.front(t, hub, key, inner))...)
}

// v1CellFront returns a daemon socket that does not answer as it is: no daemon, no business.
func v1CellFront(t *testing.T, hub, key, inner string) string {
	t.Helper()
	if inner != "" {
		if conn, err := net.DialTimeout("unix", inner, time.Second); err != nil {
			return inner
		} else {
			conn.Close()
		}
	}
	hubURL, err := url.Parse(hub)
	if err != nil {
		t.Fatalf("hub URL %q: %v", hub, err)
	}
	toHub := httputil.NewSingleHostReverseProxy(hubURL)
	base := toHub.Director
	toHub.Director = func(r *http.Request) {
		base(r)
		r.URL.Path = strings.TrimPrefix(r.URL.Path, "/aihub")
		r.URL.RawPath = ""
		r.Header.Del("X-PF-Profile")
		r.Header.Set("Authorization", "Bearer "+key)
	}
	toHub.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		b, _ := json.Marshal(map[string]string{"code": "DAEMON-503", "detail": "Cell \"default\": its AIHub " + hub + " is unreachable: " + err.Error()})
		_, _ = w.Write(b)
	}
	var toDaemon http.Handler = http.NotFoundHandler()
	if inner != "" {
		toDaemon = &httputil.ReverseProxy{
			Director: func(r *http.Request) { r.URL.Scheme, r.URL.Host = "http", "daemon" },
			// no idle connection outlives a relayed request: the daemon's fd
			// table (the leak probes) must see only the CLI's own traffic
			Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", inner)
			}},
		}
	}
	sock := filepath.Join(shortTmp(t, "pffront"), "f.sock")
	lst, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("front listen: %v", err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/aihub/") {
			toHub.ServeHTTP(w, r)
			return
		}
		if inner == "" && r.Method == http.MethodGet && r.URL.Path == "/profiles" {
			// a front with no daemon behind it still answers the CLI
			// resolver like a one-Cell Host (an empty effective index)
			_, _ = w.Write([]byte(`{"profiles":[],"index":[]}`))
			return
		}
		toDaemon.ServeHTTP(w, r)
	})}
	go func() { _ = srv.Serve(lst) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sock
}

// v1CellStateDir: every Cell writes under <data-dir>/cells/<profile>; a runtime running straight on its dir has no cells/.
func v1CellStateDir(dataDir string) string {
	cell := filepath.Join(dataDir, "cells", "default")
	if _, err := os.Stat(cell); err == nil {
		return cell
	}
	return dataDir
}

// Every local origin gets its own forge-shaped host: the first insteadOf mapping wins on an equal-length tie, so a shared host
// would send the second test to the first one's deleted directory.
func TestLeaseableProjectReposMapPerCall(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dirs := []string{t.TempDir(), t.TempDir()}
	var repos []api.ProjectRepo
	for _, d := range dirs {
		bare := filepath.Join(d, "demo.git")
		cmd := exec.Command("git", "init", "-q", "--bare", "-b", "main", bare)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git init --bare: %v\n%s", err, out)
		}
		repos = append(repos, api.ProjectRepo{Name: "demo", URL: "file://" + bare})
	}
	for round := 0; round < 2; round++ {
		got := leaseableProjectRepos(t, repos)
		for i, r := range got {
			if !strings.HasPrefix(r.URL, "https://forge.invalid/") {
				t.Fatalf("round %d repo %d URL %q, want a forge-shaped URL", round, i, r.URL)
			}
			out, err := exec.Command("git", "ls-remote", "--get-url", r.URL).Output()
			if err != nil {
				t.Fatalf("git ls-remote --get-url %s: %v", r.URL, err)
			}
			if want := "file://" + filepath.Join(dirs[i], "demo.git"); strings.TrimSpace(string(out)) != want {
				t.Fatalf("round %d repo %d resolves to %q, want %q (a shared insteadOf host across calls)", round, i, strings.TrimSpace(string(out)), want)
			}
		}
	}
}

func eventBody(t *testing.T, e protocol.EventEntry, v any) {
	t.Helper()
	if len(e.Body) == 0 {
		t.Fatalf("event %s has no body", e.Kind)
	}
	if err := json.Unmarshal(e.Body, v); err != nil {
		t.Fatalf("event %s body: %v", e.Kind, err)
	}
}

// v1FilePf runs pf the way a human session does.
func v1FilePf(t *testing.T, inst *v1Install, sock string, args ...string) (out, errOut string, code int) {
	t.Helper()
	home := t.TempDir()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "XDG_CONFIG_HOME=" + home, "PF_SERVER=" + inst.url,
		"PF_API_KEY=" + inst.adminKey, "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET=" + sock}
	return runPf(t, cmd)
}

func plan(first []map[string]any) []map[string]any {
	return append(first, map[string]any{"do": "envelope", "id": "review", "outcome": "completed"})
}
