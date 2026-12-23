// carries: apps/station/src/engine/connect.ts, packages/workitem/src/jobs/laneclaim.ts, packages/settings/src/model/config-file.ts, packages/workspace/src/service/workspace-settings.ts, packages/execution/src/tools/start.ts, test/fakepi/project.go, test/fixtures/butler/fake-pi.mjs
package test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func w079Project(t *testing.T, inst *v1Install, name string, value map[string]any) {
	t.Helper()
	fixtureProjectSettings(t, inst, name, value)
}

func w079Models(models ...string) map[string]any {
	return map[string]any{"models": models}
}

func w079Steps(steps map[string]any) map[string]any {
	return map[string]any{"workflows": map[string]any{vehicleLane: map[string]any{"step": steps}}}
}

// Simulate a manual edit without exposing a partially written file to a live reader.
func w079Edit(t *testing.T, cfg, body string) {
	t.Helper()
	tmp := fixtureRawConfig(t, cfg+".tmp", body)
	if err := os.Rename(tmp, cfg); err != nil {
		t.Fatal(err)
	}
}

// w079GitRepo creates a real git repo (one commit carrying markerName
// with markerContent) at dir and answers its HEAD SHA.
func w079GitRepo(t *testing.T, dir, markerName, markerContent string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, markerName), []byte(markerContent), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-m", "w079 init")
	return strings.TrimSpace(gitRun(t, dir, "rev-parse", "HEAD"))
}

// w079Remote is one local fake registry remote: a real git repo served
// over file://, carrying its own marker commit.
func w079Remote(t *testing.T, markerName, markerContent string) (url, head string) {
	t.Helper()
	dir := t.TempDir()
	head = w079GitRepo(t, dir, markerName, markerContent)
	return "file://" + dir, head
}

// The CLI needs a cwd inside a mapped workspace for project inference.
type w079Env struct {
	home   string
	config string
	cwd    string
	socket string
}

// w079Pf runs the real pf binary once with a working directory and
// returns (combined output, exit code), asserting nothing.
func w079Pf(t *testing.T, inst *v1Install, e w079Env, args ...string) (string, int) {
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
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + e.home,
		"XDG_CONFIG_HOME=" + xdg,
	}
	if e.socket != "" {
		env = append(env, "PF_DAEMON_SOCKET="+e.socket)
	}
	argv := make([]string, 0, len(args)+2)
	if e.config != "" {
		argv = append(argv, "--config", e.config)
	}
	argv = append(argv, args...)
	cmd := exec.Command(pfPath, argv...)
	if e.cwd != "" {
		cmd.Dir = e.cwd
	}
	cmd.Env = env
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v (cwd %s): %v", argv, e.cwd, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), code
}

// w079PfWant asserts one w079 CLI run's exit code and answers the
// combined output (wantExit < 0 = must succeed).
func w079PfWant(t *testing.T, inst *v1Install, wantExit int, e w079Env, args ...string) string {
	t.Helper()
	out, code := w079Pf(t, inst, e, args...)
	if wantExit < 0 && code != 0 {
		t.Fatalf("pf %v (cwd %s): exit %d, want success (output %q)", args, e.cwd, code, out)
	}
	if wantExit >= 0 && code != wantExit {
		t.Fatalf("pf %v (cwd %s): exit %d, want %d (output %q)", args, e.cwd, code, wantExit, out)
	}
	return out
}

// w079CapsuleRaw answers the raw capsule.json bytes of one capsule.
func w079CapsuleRaw(t *testing.T, capDir string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "capsule.json"))
	if err != nil {
		t.Fatalf("capsule.json of %s: %v", capDir, err)
	}
	return string(raw)
}

// w079Identity is the loose read of the capsule.json fields the
// spec pins as unchanged (work_item_id / project / bundle_name / the
// Repos name→SHA baselines).
type w079Identity struct {
	WorkItemID string            `json:"work_item_id"`
	Project    string            `json:"project"`
	BundleName string            `json:"bundle_name"`
	Repos      map[string]string `json:"repos"`
}

// w079IdentityOf decodes one capsule.json's identity.
func w079IdentityOf(t *testing.T, capDir string) *w079Identity {
	t.Helper()
	var id w079Identity
	if err := json.Unmarshal([]byte(w079CapsuleRaw(t, capDir)), &id); err != nil {
		t.Fatalf("capsule.json of %s does not decode: %v", capDir, err)
	}
	return &id
}

// Both the durable claim and the active run must carry the whole chain, not just the first model.
func w079Frozen(t *testing.T, dir string, defaults, fix, review []string) {
	t.Helper()
	for _, file := range []string{"claim.json", "run.json"} {
		var r struct {
			Settings struct {
				Models []string
				Step   map[string]struct{ Models []string }
			}
		}
		if err := json.Unmarshal(w22Read(t, filepath.Join(dir, file)), &r); err != nil {
			t.Fatal(err)
		}
		s := r.Settings
		if !slices.Equal(s.Models, defaults) || !slices.Equal(s.Step["fix"].Models, fix) || !slices.Equal(s.Step["review"].Models, review) {
			t.Fatalf("%s settings %+v, want default %v fix %v review %v", file, s, defaults, fix, review)
		}
	}
}

// w079Refused asserts one pre-claim refusal of wi: the `pf submit`
// itself failed (the daemon's synchronous pre-check surfaces the typed
// DAEMON-414 to the submitter) with every needle in its output, and the
// outcome is STABLE — polled for a few seconds, the WI never leaves
// queued at aihub (it is never claimed, not even transiently), no
// capsule exists for it, and the daemon keeps serving.
func w079Refused(t *testing.T, d *w113Daemon, inst *v1Install, wi, submitOut string, submitCode int, needles ...string) {
	t.Helper()
	w079RefusalOutput(t, wi, submitOut, submitCode, needles...)
	w079StayQueued(t, d, inst, []w079RefusedWI{{wi: wi, capDir: w113RunDir(d, wi)}})
	d.pfWant(inst, -1, "watch", "--host")
}

// w079RefusalOutput asserts the synchronous half of a pre-claim
// refusal: the `pf submit` of wi failed with DAEMON-414 and every
// needle in its output.
func w079RefusalOutput(t *testing.T, wi, submitOut string, submitCode int, needles ...string) {
	t.Helper()
	if submitCode == 0 {
		t.Fatalf("pf submit of %s succeeded; want a DAEMON-414 refusal (output %q)", wi, submitOut)
	}
	for _, n := range append([]string{"DAEMON-414"}, needles...) {
		if !strings.Contains(submitOut, n) {
			t.Fatalf("submit refusal of %s misses %q (output %q)", wi, n, submitOut)
		}
	}
}

// w079RefusedWI is one refused work item the stability window watches:
// its id, the capsule dir a claim would materialize, and a case name
// for the failure message ("" outside a table).
type w079RefusedWI struct {
	name, wi, capDir string
}

// w079RefusalWindow is how long a refused work item is watched for a
// (wrong) claim after its refusal.
const w079RefusalWindow = 3 * time.Second

// w079StayQueued asserts the stable half of a pre-claim refusal over ONE
// window of w079RefusalWindow starting now (every item was refused
// before the call, so each is watched at least that long after its own
// refusal): no item ever leaves queued at aihub and no capsule appears.
// The last sweep starts after the window closes and also reads aihub's
// durable event history, where any claim — however briefly held — left a
// session_claimed event.
func w079StayQueued(t *testing.T, d *w113Daemon, inst *v1Install, refused []w079RefusedWI) {
	t.Helper()
	deadline := time.Now().Add(w079RefusalWindow)
	for {
		closed := time.Now().After(deadline)
		for _, r := range refused {
			label := r.wi
			if r.name != "" {
				label = fmt.Sprintf("%s (case %q)", r.wi, r.name)
			}
			if status := inst.wiStatus(t, r.wi); status != "ready" {
				t.Fatalf("refused work item %s left the ready state: status %q — a pre-claim refusal must never claim it (log tail %s)", label, status, d.logTail())
			}
			if _, err := os.Stat(r.capDir); !os.IsNotExist(err) {
				t.Fatalf("refused claim of %s: expected no capsule at %s, stat: %v", label, r.capDir, err)
			}
			if closed && strings.Contains(wiRawWithEvents(t, inst, r.wi), `"session_claimed"`) {
				t.Fatalf("refused work item %s was claimed at some point: aihub recorded session_claimed", label)
			}
		}
		if closed {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func w079Config(t *testing.T, inst *v1Install, chain []string, wss ...w113WS) string {
	t.Helper()
	spaces := map[string]map[string]any{}
	for _, ws := range wss {
		spaces[ws.key] = fixtureWorkspace("default", ws.projects...)
	}
	return fixtureConfig(t, "", map[string]any{"default_models": chain}, map[string]map[string]any{"default": fixtureHub(inst.url, inst.adminKey)}, spaces)
}

func w079Setup(t *testing.T, inst *v1Install, wss ...w113WS) *w113Daemon {
	t.Helper()
	d := w113SessionDaemon(t, inst, w113DOptConfig(w079Config(t, inst, fixtureHostChain, wss...)))
	d.start()
	return d
}

func w079Submit(t *testing.T, d *w113Daemon, inst *v1Install, wi string) string {
	t.Helper()
	d.pfWant(inst, -1, "submit", wi)
	dir := w113RunDir(d, wi)
	waitGateStart(t, dir)
	return dir
}

func w079Run(t *testing.T, d *w113Daemon, inst *v1Install, project, wi string, defaults, fix, review []string) string {
	t.Helper()
	dir := w079Submit(t, d, inst, wi)
	w113WaitRunDone(t, dir, 240*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	id := w079IdentityOf(t, dir)
	if id.WorkItemID != wi || id.Project != project || id.BundleName != vehicleLane {
		t.Fatalf("wrong capsule identity for %s/%s: %+v", project, wi, id)
	}
	w079Frozen(t, dir, defaults, fix, review)
	head := func(step []string) string {
		if len(step) == 0 {
			return defaults[0]
		}
		return step[0]
	}
	dispatchSequence(t, dir, []string{head(fix), head(review)}, nil)
	checkGateRun(t, dir, "done", 0, "fix:done", "review:done")
	return dir
}

func w079NoLeak(t *testing.T, dir string, other ...string) {
	t.Helper()
	for _, file := range []string{"capsule.json", "claim.json", "run.json"} {
		raw := gateRead(t, dir, file)
		for _, token := range append(other, "effective_candidates") {
			if strings.Contains(raw, token) {
				t.Fatalf("%s in %s leaked %q", file, dir, token)
			}
		}
	}
}

func TestAbsentAndEmptyYamlRunExactlyAsHead(t *testing.T) {
	remoteURL, remoteHead := w079Remote(t, "w079reg.txt", "registry marker\n")
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "w079reg", URL: remoteURL}})
	w113EnsureProject(t, inst, "w079other")
	ws := t.TempDir()
	// Task git strips GIT_*; use the harness's isolated HOME with the local forge rewrite.
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e", "w079other"}})
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg), w113DOptHome(filepath.Dir(os.Getenv("GIT_CONFIG_GLOBAL"))))
	d.start()
	for _, name := range []string{"absent", "comments-only", "project not listed"} {
		switch name {
		case "comments-only":
			w079Edit(t, cfg, string(w22Read(t, cfg))+"\n# no project model declarations\n")
		case "project not listed":
			w079Project(t, inst, "w079other", w079Steps(map[string]any{
				"fix": w079Models("pi:fixture/w079-other-model"), "review": w079Models("pi:fixture/w079-other-model"),
			}))
		}
		wi := w113SessionWI(t, inst, "e2e", name, envelopeVehicle())
		dir := w079Run(t, d, inst, "e2e", wi, fixtureHostChain, nil, nil)
		w079NoLeak(t, dir, "w079-other-model")
		if raw := w079CapsuleRaw(t, dir); strings.Contains(raw, "yaml") || strings.Contains(raw, "config.toml") || strings.Contains(raw, `"models"`) {
			t.Fatalf("%s: fabricated model audit in capsule.json", name)
		}
		id := w079IdentityOf(t, dir)
		if len(id.Repos) != 1 || id.Repos["w079reg"] != remoteHead {
			t.Fatalf("%s: Repos baselines changed: %v (want w079reg=%s)", name, id.Repos, remoteHead)
		}
		marker, err := os.ReadFile(filepath.Join(dir, "repos", "w079reg", "w079reg.txt"))
		if err != nil || string(marker) != "registry marker\n" {
			t.Fatalf("%s: the registry clone did not land: %q, %v", name, marker, err)
		}
	}
}

// The lane supplies the step ids, not models. Step models override the host default chain at claim time.
func TestPerProjectModelPrecedence(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	w113EnsureProject(t, inst, "w079third")
	ws := t.TempDir()
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e", "acme-ops", "w079third"}})
	w079Project(t, inst, "e2e", w079Steps(map[string]any{
		"fix": w079Models("pi:fixture/w079-e2e-code-a", "pi:fixture/w079-e2e-code-b"),
	}))
	w079Project(t, inst, "acme-ops", w079Steps(map[string]any{
		"review": w079Models("pi:fixture/w079-acme-ops-def"),
	}))
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	wiE := w113SessionWI(t, inst, "e2e", "e2e models", envelopeVehicle())
	e := w079Run(t, d, inst, "e2e", wiE, fixtureHostChain, []string{"pi:fixture/w079-e2e-code-a", "pi:fixture/w079-e2e-code-b"}, nil)
	wiI := w113SessionWI(t, inst, "acme-ops", "acme-ops models", envelopeVehicle())
	i := w079Run(t, d, inst, "acme-ops", wiI, fixtureHostChain, nil, []string{"pi:fixture/w079-acme-ops-def"})
	wiT := w113SessionWI(t, inst, "w079third", "unlisted project models", envelopeVehicle())
	third := w079Run(t, d, inst, "w079third", wiT, fixtureHostChain, nil, nil)
	w079NoLeak(t, e, "w079-acme-ops")
	w079NoLeak(t, i, "w079-e2e")
	w079NoLeak(t, third, "w079-e2e", "w079-acme-ops")
}

func TestProjectStepOnlyFallsThroughToBundle(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	d := w079Setup(t, inst, w113WS{key: ws, projects: []string{"e2e"}})
	w079Project(t, inst, "e2e", w079Steps(map[string]any{"review": w079Models("pi:fixture/w079-spec-x")}))
	wi := w113SessionWI(t, inst, "e2e", "step-only list", envelopeVehicle())
	w079Run(t, d, inst, "e2e", wi, fixtureHostChain, nil, []string{"pi:fixture/w079-spec-x"})
}

func TestOneDaemonTwoWorkspacesTwoYamls(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	wsA, wsB := t.TempDir(), t.TempDir()
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: wsA, projects: []string{"e2e"}}, w113WS{key: wsB, projects: []string{"acme-ops"}})
	w079Project(t, inst, "e2e", w079Steps(map[string]any{
		"fix": w079Models("pi:fixture/w079a-flow"), "review": w079Models("pi:fixture/w079a-flow"),
	}))
	w079Project(t, inst, "acme-ops", w079Steps(map[string]any{"fix": w079Models("pi:fixture/w079b-code")}))
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	wiA := w113SessionWI(t, inst, "e2e", "two-workspace claim A", envelopeVehicle())
	a := w079Run(t, d, inst, "e2e", wiA, fixtureHostChain, []string{"pi:fixture/w079a-flow"}, []string{"pi:fixture/w079a-flow"})
	wiB := w113SessionWI(t, inst, "acme-ops", "two-workspace claim B", envelopeVehicle())
	b := w079Run(t, d, inst, "acme-ops", wiB, fixtureHostChain, []string{"pi:fixture/w079b-code"}, nil)
	w079NoLeak(t, a, "w079b-code")
	w079NoLeak(t, b, "w079a-flow")
}

func TestYamlEditGovernsNextClaimNoRestart(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e"}})
	steps := func(model string) map[string]any {
		return w079Steps(map[string]any{"fix": w079Models(model), "review": w079Models(model)})
	}
	w079Project(t, inst, "e2e", steps("pi:fixture/w079-edit-v1"))
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	pid := d.cmd.Process.Pid
	wiA := w113SessionWI(t, inst, "e2e", "first claim", envelopeVehicle())
	a := w079Run(t, d, inst, "e2e", wiA, fixtureHostChain, []string{"pi:fixture/w079-edit-v1"}, []string{"pi:fixture/w079-edit-v1"})
	w079Project(t, inst, "e2e", steps("pi:fixture/w079-edit-v2"))
	engineReloadOK(t, d.sock, "default")
	wiB := w113SessionWI(t, inst, "e2e", "second claim", envelopeVehicle())
	b := w079Run(t, d, inst, "e2e", wiB, fixtureHostChain, []string{"pi:fixture/w079-edit-v2"}, []string{"pi:fixture/w079-edit-v2"})
	w079NoLeak(t, a, "w079-edit-v2")
	w079NoLeak(t, b, "w079-edit-v1")
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the daemon process %d did not survive the config edit: %v", pid, err)
	}
}

// A manual edit can bypass the settings page. Admission must reject it before a claim.
func TestInvalidYamlRefusesWithoutClaim(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	d := w079Setup(t, inst, w113WS{key: ws, projects: []string{"e2e"}})

	base := string(w22Read(t, d.config)) + "\n"
	project := fmt.Sprintf("[workspace.%q.project.e2e]", ws)
	cases := []struct{ name, edit, diagnostic string }{
		{"torn yaml", "models = [", "line"},
		{"old shape projects", `projects = []`, "project.e2e.projects"},
		{"old shape workflow_defaults", `workflow_defaults = {}`, "project.e2e.workflow_defaults"},
		{"unknown top-level key", `model = "pi:a"`, "project.e2e.model"},
		{"legacy models", `models = ["pi:a"]`, "project.e2e.models"},
		{"legacy step", `step.fix = { models = ["pi:a"] }`, "设置 › AIHub › 项目"},
		{"legacy butler", `butler = { auto_start = true }`, "设置 › AIHub › 项目"},
		{"legacy memory policy", `memory_policy = { record = ["a"] }`, "设置 › AIHub › 项目"},
		{"legacy top-level models", `[models.e2e]`, "models"},
		{"empty project entry", fmt.Sprintf("[workspace.%q.project.empty]", ws), "project.empty.hub"},
		{"duplicate project key", project, "e2e"},
		{"duplicate list key", "models = [\"pi:a\"]\nmodels = [\"pi:b\"]", "line"},
	}
	// One window after the last refusal covers every case for at least the full bound.
	var refused []w079RefusedWI
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			bad := base + c.edit + "\n"
			w079Edit(t, d.config, bad)
			wi := w113SessionWI(t, inst, "e2e", "invalid config: "+c.name, envelopeVehicle())
			out, code := d.pf(inst, "submit", wi)
			refused = append(refused, w079RefusedWI{name: c.name, wi: wi, capDir: w113RunDir(d, wi)})
			w079RefusalOutput(t, wi, out, code, "config.toml", c.diagnostic)
			if string(w22Read(t, d.config)) != bad {
				t.Fatal("submit rewrote invalid settings")
			}
			d.pfWant(inst, -1, "watch", "--host")
		})
	}
	w079StayQueued(t, d, inst, refused)
	d.pfWant(inst, -1, "watch", "--host")
}

func TestFixYamlAndResubmitIsClean(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	d := w079Setup(t, inst, w113WS{key: ws, projects: []string{"e2e"}})
	base := string(w22Read(t, d.config))
	w079Edit(t, d.config, base+"\nmodels = [\n")

	wi := w113SessionWI(t, inst, "e2e", "w079 fix-and-resubmit cycle", envelopeVehicle())
	out, code := d.pf(inst, "submit", wi)
	w079Refused(t, d, inst, wi, out, code, "config.toml", "line")
	if ents, err := os.ReadDir(filepath.Dir(w113RunDir(d, wi))); !os.IsNotExist(err) && (err != nil || len(ents) != 0) {
		t.Fatalf("the refused submit left capsule husks: %v (%v)", ents, err)
	}

	w079Edit(t, d.config, base)
	w079Project(t, inst, "e2e", w079Steps(map[string]any{
		"fix": w079Models("pi:fixture/w079-reclaimed"), "review": w079Models("pi:fixture/w079-reclaimed"),
	}))
	engineReloadOK(t, d.sock, "default")
	dir := w079Run(t, d, inst, "e2e", wi, fixtureHostChain, []string{"pi:fixture/w079-reclaimed"}, []string{"pi:fixture/w079-reclaimed"})
	// The station keeps its claim journal beside, not inside, the ticket directories.
	got := w113TopLevel(t, filepath.Dir(dir))
	got = slices.DeleteFunc(got, func(name string) bool { return name == ".claims" || name == ".members" })
	if len(got) != 1 || got[0] != wi {
		t.Fatalf("capsules dir holds %v, want exactly [%s]", got, wi)
	}
}

// A mapped project unknown to the hub cannot supply another project's settings.
func TestOtherProjectKeysDoNotRefuse(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e", "w079ghost"}})
	w113EnsureProject(t, inst, "w079ghost")
	w079Project(t, inst, "w079ghost", w079Steps(map[string]any{
		"fix": w079Models("pi:fixture/w079-other"), "review": w079Models("pi:fixture/w079-other"),
	}))
	w079Project(t, inst, "e2e", w079Steps(map[string]any{
		"fix": w079Models("pi:fixture/w079-own"), "review": w079Models("pi:fixture/w079-own"),
	}))
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	wi := w113SessionWI(t, inst, "e2e", "another project's keys", envelopeVehicle())
	dir := w079Run(t, d, inst, "e2e", wi, fixtureHostChain, []string{"pi:fixture/w079-own"}, []string{"pi:fixture/w079-own"})
	w079NoLeak(t, dir, "w079-other")
}

// Invalid settings of one project must not block another project.
func TestInvalidYamlOfOneWorkspaceDoesNotBlockAnother(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	wsA, wsB := filepath.Join(t.TempDir(), "wsA"), filepath.Join(t.TempDir(), "wsB")
	for _, p := range []string{wsA, wsB} {
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	d := w079Setup(t, inst, w113WS{key: wsA, projects: []string{"e2e"}}, w113WS{key: wsB, projects: []string{"acme-ops"}})
	fixtureProjectSettings(t, inst, "e2e", w079Steps(map[string]any{"fix": w079Models("unprefixed")}))
	wiA := w113SessionWI(t, inst, "e2e", "w079 bad project", envelopeVehicle())
	out, code := d.pf(inst, "submit", wiA)
	w079Refused(t, d, inst, wiA, out, code, "项目设置不合法", "Invalid project settings: settings.workflows."+vehicleLane+".step.fix.models[0]")
	wiB := w113SessionWI(t, inst, "acme-ops", "good project", envelopeVehicle())
	w079Run(t, d, inst, "acme-ops", wiB, fixtureHostChain, nil, nil)
}

// A quota or transport error must not consume the next candidate.
const w079ProviderErr = `upstream provider error: model "fake/w079-missing" not found (fake harness injected)`

func w079FixModels(t *testing.T, inst *v1Install, models []string) {
	t.Helper()
	w079Project(t, inst, "e2e", w079Steps(map[string]any{"fix": w079Models(models...)}))
}

func TestRotationAdvancesAndCapsOnEffectiveList(t *testing.T) {
	const a, b, c = "pi:fixture/w079r-a", "pi:fixture/w079r-b", "pi:fixture/w079r-c"
	for _, tc := range []struct {
		name   string
		models []string
		capped bool
	}{
		{"two failures pin the third entry", []string{a, b, c}, false},
		{"two failures on a two-entry list end at its last entry and wait", []string{a, b}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inst := newV1Install(t)
			ws := t.TempDir()
			cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e"}})
			w079FixModels(t, inst, tc.models)
			d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
			d.start()
			wi := w113SessionWI(t, inst, "e2e", "rotate on the effective list: "+tc.name, []map[string]any{
				{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
				{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
				w222Env("fix"), w222Env("review"),
			})
			dir := w079Submit(t, d, inst, wi)
			w079Frozen(t, dir, fixtureHostChain, tc.models, nil)
			if tc.capped {
				waitUntil(t, 180*time.Second, "no owner wait on model exhaustion", func() bool {
					return boundaryStatus(t, dir) == "needs_owner" && inst.wiStatus(t, wi) == "paused"
				})
				r := gateRun(t, dir)
				holder := inst.sessionOf(t, wi)
				if r.Step != "fix" || r.Awaiting != "owner" || r.Session != "" || holder.Fingerprint == "" || holder.CleanPause {
					t.Fatalf("expected model wait at fix, got %+v", r)
				}
				entries := gateLedger(t, dir)
				last := entries[len(entries)-1].Change
				if len(entries) != 6 || last.Kind != "decision" || last.Action != "park" || last.Why != "model_wait: exit_model_class" {
					t.Fatalf("want exactly two attempts then one model wait: %+v", entries)
				}
				starts := boundaryStarts(t, dir, "fix")
				if len(starts) != 2 || starts[0].Model != a || starts[1].Model != b ||
					starts[0].Session == "" || starts[1].Session == "" || starts[0].Session == starts[1].Session {
					t.Fatalf("expected two distinct sessions on %v, got %+v", tc.models, starts)
				}
				pf471PauseAndCancel(t, d, inst, wi)
				if got := modelRPCs(t, dir); !slices.Equal(got, []string{"fixture/w079r-a", "fixture/w079r-b"}) || len(w159Spawns(t, dir, "fakepi.jsonl")) != 2 {
					t.Fatalf("expected exactly two dispatches without wraparound, RPC %v", got)
				}
			} else {
				w113WaitRunDone(t, dir, 300*time.Second)
				inst.waitWIStatus(t, wi, "done", 90*time.Second)
				dispatchSequence(t, dir, []string{a, b, c, fixtureHostChain[0]}, []string{"exit_model_class", "exit_model_class"})
			}
			if causes := boundaryFailures(t, dir); !slices.Equal(causes, []string{"exit_model_class", "exit_model_class"}) {
				t.Fatalf("expected two provider failures, got %v", causes)
			}
		})
	}
}

// A rework can start fresh or resume. This project asks to resume the judged fix;
// only the station knows which session and candidate that means.
const w079ReworkBrain = `
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
export function guard() {
  process.on('uncaughtException', e => { appendFileSync('rework-errors.log', e.stack + '\n'); process.exit(1); });
}
export function createBrain() {
  return { stop() {}, tokens: () => 100, prompt(text) {
    const lines = text.split('\n');
    const batch = JSON.parse(lines.find(line => line.startsWith('{"hub":')));
    const pf = (...args) => JSON.parse(execFileSync('pf', ['--json', ...args], {encoding: 'utf8'}));
    if (!process.env.PF_BUTLER_WI) {
      for (const {kind, wi} of batch.events) {
        if (kind === 'wi.ready' || kind === 'wi.submitted') pf('agent', 'start', '--role', 'ticket-butler', wi);
        else if (kind === 'ticket.accept_requested') {
          const r = pf('run', 'show', wi);
          if (r.status === 'active' && r.awaiting === 'acceptance') {
            pf('run', 'wrap', wi);
            pf('run', 'decide', wi, '--done', '--why', '验收通过', '--expect', r.step + '@' + r.round);
          }
        }
      }
      return 'Project wake read.';
    }
    for (const {kind, wi} of batch.events) {
      const run = (verb, ...args) => pf('run', verb, wi, ...args);
      const launch = (step, ...args) => pf('agent', 'start', '--role', 'step', wi, step, ...args);
      if (kind === 'run.opened') {
        const r = run('show');
        if (r.status === 'active' && r.awaiting === 'butler' && !r.step) launch('fix');
        continue;
      } else if (kind !== 'step.ended' && kind !== 'step.handed_off') continue;
      const r = run('show');
      if (r.status !== 'active' || r.awaiting !== 'butler') continue;
      if (!r.step) launch('fix');
      else if (kind === 'step.ended') {
        const prefix = '# ' + wi + ' — ';
        const lane = lines.find(line => line.startsWith(prefix)).slice(prefix.length);
        const ledger = readFileSync(join(dirname(dirname(lane)), 'ledger.jsonl'), 'utf8');
        const changes = ledger.trim().split('\n').map(line => JSON.parse(line).change);
        const last = changes.at(-1);
        const start = changes.at(-2);
        if (last.cause !== 'exit_model_class' || last.session !== start.session) throw Error('Unexpected exit');
        const models = r.settings.step?.[r.step]?.models ?? r.settings.models;
        const [harness, ...rest] = models[models.indexOf(start.model) + 1].split(':');
        launch(r.step, '--harness', harness, '--model', rest.join(':'));
      } else {
        const h = r.handoff;
        const decide = (...args) => run('decide', ...args, '--why', r.step + ': ' + h.body, '--expect', r.step + '@' + r.round);
        if (r.step === 'fix' && h.status === 'done') {
          decide('--next', 'review');
          launch('review');
        } else if (h.status === 'fail' && h.header.verdict === 'redo') {
          decide('--rework', 'fix');
          launch('fix', '--resume');
        } else if (h.status === 'done' && h.header.verdict === 'merge') decide('--accept');
        else throw Error('Unexpected handoff');
      }
    }
    return 'Read review wake.';
  } };
}`

func w079Rework(t *testing.T, fix []string) {
	t.Helper()
	inst := newV1Install(t)
	ws := t.TempDir()
	brain := t.TempDir()
	w25e2eWrite(t, brain, "fake-pi.mjs", gateRead(t, v1Root(t), "test/fixtures/butler/fake-pi.mjs"))
	w25e2eWrite(t, brain, "brain.mjs", w079ReworkBrain)
	pi := filepath.Join(brain, "pi")
	script := fmt.Sprintf("#!/bin/sh\nif [ \"$PF_ACTOR\" = butler ]; then exec node %q \"$@\"; fi\nexec %q \"$@\"\n", filepath.Join(brain, "fake-pi.mjs"), inst.fakepiPath)
	if err := os.WriteFile(pi, []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	// The project uses the same host default as review; its Pi fixture advertises this model.
	defaults := []string{"pi:fixture/butler-model", "pi:fixture/second"}
	cfg := w079Config(t, inst, defaults, w113WS{key: ws, projects: []string{"e2e"}})
	if fix != nil {
		w079FixModels(t, inst, fix)
	}
	inst.fakepiPath = pi
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg), func(d *w113Daemon) { d.fakepi = pi })
	d.start()
	t.Cleanup(func() {
		if b, err := os.ReadFile(filepath.Join(ws, "rework-errors.log")); err == nil {
			t.Errorf("project: %s", b)
		}
	})
	const why = "missing coverage of the edited branch"
	wi := w113SessionWI(t, inst, "e2e", "resume the judged fix on its effective candidate", []map[string]any{
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr},
		w222Env("fix"),
		{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": map[string]string{"fail_reason": "---\nverdict: redo\n---\n" + why}},
		w222Env("fix"), gatePass(),
	})
	dir := w079Submit(t, d, inst, wi)
	w113WaitRunDone(t, dir, 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	w079Frozen(t, dir, defaults, fix, nil)
	chain := fix
	if chain == nil {
		chain = defaults
	}
	if got := boundaryFailures(t, dir); !slices.Equal(got, []string{"exit_model_class"}) {
		t.Fatalf("expected exactly one provider failure: %v", got)
	}
	f := boundaryStarts(t, dir, "fix")
	if len(f) != 3 || f[0].Model != chain[0] || f[1].Model != chain[1] || f[2].Model != chain[1] ||
		f[0].Session == f[1].Session || f[1].Session == "" || f[1].Session != f[2].Session {
		t.Fatalf("fix must advance and resume the judged session on %v: %+v", chain, f)
	}
	p := w159Spawns(t, dir, "fakepi.jsonl")
	if len(p) != 5 || p[3]["resume"] != true || p[1]["session"] == nil || p[1]["session"] == "" || p[1]["session"] != p[3]["session"] {
		t.Fatalf("expected five spawns with a resume of the judged transcript, got %d", len(p))
	}
	head := strings.TrimPrefix(defaults[0], "pi:")
	second := strings.TrimPrefix(chain[1], "pi:")
	if rpc := modelRPCs(t, dir); !slices.Equal(rpc, []string{strings.TrimPrefix(chain[0], "pi:"), second, head, second, head}) {
		t.Fatalf("wrong rotation or re-entry, RPC %v", rpc)
	}
	hs := gateRows[gateHandoff](t, gateRead(t, dir, "handoffs.jsonl"))
	if len(hs) != 4 || gateRun(t, dir).Rework != 1 ||
		hs[0].Session != f[1].Session || hs[0].Status != "done" ||
		hs[1].Step != "review" || hs[1].Status != "fail" || hs[1].Header["verdict"] != "redo" || !strings.Contains(hs[1].Body, why) ||
		hs[2].Session != f[2].Session || hs[2].Status != "done" ||
		hs[3].Step != "review" || hs[3].Status != "done" || hs[3].Header["verdict"] != "merge" {
		t.Fatalf("expected one failed review followed by a successful rework: %+v", hs)
	}
	checkReviewRework(t, gateLedger(t, dir), hs[1], hs[2], why)
}

func TestGateFailRewindKeepsTheEffectiveCandidate(t *testing.T) {
	w079Rework(t, []string{"pi:fixture/w079g-a", "pi:fixture/w079g-b"})
}

func TestRotationUntouchedWithoutYaml(t *testing.T) {
	w079Rework(t, nil)
}

func TestRestartReadsLiveYaml(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	old := []string{"pi:fixture/w079-m1", "pi:fixture/w079-m2"}
	next := []string{"pi:fixture/w079-n1", "pi:fixture/w079-n2"}
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: ws, projects: []string{"e2e"}})
	w079FixModels(t, inst, old)
	wi := w113SessionWI(t, inst, "e2e", "restart keeps the snapshot", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 8000},
		w222Env("fix"), w222Env("review"),
	})
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	dir := w079Submit(t, d, inst, wi)
	waitModelRun(t, dir, "active", "fix", 90*time.Second)
	waitUntil(t, 2*time.Second, "first fix did not reach Pi", func() bool { return len(modelRPCs(t, dir)) == 1 })
	w079Frozen(t, dir, fixtureHostChain, old, nil)
	holder := inst.sessionOf(t, wi)
	if holder.Fingerprint == "" || gateRun(t, dir).Session == "" {
		t.Fatal("expected an in-flight claim")
	}
	d.crash()
	killOrphans(wi)
	w079FixModels(t, inst, next)
	d2 := w113SessionDaemon(t, inst, w113DOptConfig(cfg), w113DOptSock(d.sock), w113DOptDataDir(d.dataDir))
	d2.start()
	w113WaitRunDone(t, dir, 300*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	w079Frozen(t, dir, fixtureHostChain, old, nil)
	starts := dispatchSequence(t, dir, []string{old[0], old[0], fixtureHostChain[0]}, []string{"station_restart"})
	if starts[0].Session != starts[1].Session {
		t.Fatalf("lost interrupted fix: %+v", starts)
	}
	fresh := w113SessionWI(t, inst, "e2e", "next claim reads edited settings", envelopeVehicle())
	w079Run(t, d2, inst, "e2e", fresh, fixtureHostChain, next, nil)
}

// ---------------------------------------------------------------------------
// pf file create — project inference from the config.toml mapping.
// ---------------------------------------------------------------------------

func w079FileEnv(t *testing.T, inst *v1Install, ws string, projects ...string) w079Env {
	t.Helper()
	d := w079Setup(t, inst, w113WS{key: ws, projects: projects})
	return w079Env{config: d.config, socket: d.sock, cwd: ws}
}

// TestSingleProjectWorkspaceInfersDefault: a cwd inside a mapped
// workspace that lists exactly ONE project gets that project as the
// create's default.
func TestSingleProjectWorkspaceInfersDefault(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	env := w079FileEnv(t, inst, ws, "e2e")
	goal := "w079 inferred default project goal"
	out := w079PfWant(t, inst, -1, env, "file", "create", "--goal", goal)
	if !strings.Contains(out, goal) {
		t.Fatalf("pf file create (inferred): output does not carry the created item (output %q)", out)
	}
	items, err := listWorkItems(inst, "e2e", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if it.Goal == goal {
			return
		}
	}
	t.Fatalf("the inferred create produced no work item in e2e (items %+v)", items)
}

// TestMultiProjectWorkspaceAsksForProject: a workspace mapping two
// projects never silently picks one.
func TestMultiProjectWorkspaceAsksForProject(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "w079second")
	ws := t.TempDir()
	env := w079FileEnv(t, inst, ws, "e2e", "w079second")
	out, code := w079Pf(t, inst, env, "file", "create", "--goal", "w079 multi-project no pick")
	if code != 1 || !strings.Contains(out, "--project") {
		t.Fatalf("pf file create (two projects, no --project): exit %d, output %q; want exit 1 asking for --project", code, out)
	}
	for _, project := range []string{"e2e", "w079second"} {
		items, err := listWorkItems(inst, project, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 0 {
			t.Fatalf("the errored create still produced work items in %s: %+v", project, items)
		}
	}
}

// TestUnmatchedCwdRequiredProjectErrorStands: a cwd matching no
// mapped workspace keeps the required-project error.
func TestUnmatchedCwdRequiredProjectErrorStands(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	env := w079FileEnv(t, inst, ws, "e2e")
	env.cwd = t.TempDir()
	out, code := w079Pf(t, inst, env, "file", "create", "--goal", "w079 unmatched cwd no default")
	if code != 1 {
		t.Fatalf("pf file create (unmatched cwd): exit %d, want 1 (output %q)", code, out)
	}
	for _, tok := range []string{"--project", "required", "[workspace", "doctor"} {
		if !strings.Contains(out, tok) {
			t.Fatalf("the #113 error lost the %q guidance token (output %q)", tok, out)
		}
	}
}

func TestExplicitProjectBypassesInference(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "w079second")
	ws := t.TempDir()
	env := w079FileEnv(t, inst, ws, "e2e", "w079second")
	// Invalid project settings on AIHub cannot invalidate an otherwise usable mapping.
	fixtureProjectSettings(t, inst, "e2e", w079Steps(map[string]any{"fix": w079Models("unprefixed")}))
	goal := "explicit project after invalid settings edit"
	w079PfWant(t, inst, -1, env, "file", "create", "--project", "e2e", "--goal", goal)
	items, err := listWorkItems(inst, "e2e", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if it.Goal == goal && it.ProjectName == "e2e" {
			return
		}
	}
	t.Fatalf("the explicit --project e2e create did not land in e2e (items %+v)", items)
}

// ---------------------------------------------------------------------------
// Skill documentation — the greppable floors.
// ---------------------------------------------------------------------------

func w079Doc(t *testing.T, parts ...string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(append([]string{v1Root(t)}, parts...)...))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestInitFragmentPointerAndWorkspaceInit(t *testing.T) {
	start := w079Doc(t, "docs", "getting-started.md")
	if !strings.Contains(start, "host Bundle") {
		t.Fatal("missing host Bundle installation guidance")
	}
	// QR scanning and branch sync elsewhere on these pages do not explain workspace setup.
	setup := strings.ToLower(strings.Join(strings.Fields(w521Section(start, "4. Bind a workspace")), " "))
	for _, tok := range []string{
		"settings › workspaces", "registration initializes the workspace layout",
		"scan the directory", "select only the projects", "does not sync local folders to aihub",
		"reference/config.md",
	} {
		if !strings.Contains(setup, tok) {
			t.Errorf("workspace setup does not carry %q", tok)
		}
	}
	config := w079Doc(t, "docs", "reference", "config.md")
	for _, tok := range []string{"config.toml", `[workspace."<path>".project.<project>]`, "`models`", "`workflows.<lane>.step.<id>.models`"} {
		if !strings.Contains(config, tok) {
			t.Errorf("configuration guide does not carry %q", tok)
		}
	}
}

func TestSkillTeachesModelsYaml(t *testing.T) {
	text := w079Doc(t, "skills", "polyforge", "SKILL.md")
	for _, tok := range []string{"config.toml", "`models`", "DAEMON-414"} {
		if !strings.Contains(text, tok) {
			t.Fatalf("SKILL.md does not teach %q", tok)
		}
	}
	for _, retired := range []string{"workflow_defaults", "`projects` section", "drift", ".polyforge.yaml", "cli.toml"} {
		if strings.Contains(text, retired) {
			t.Fatalf("SKILL.md still teaches the retired %q", retired)
		}
	}
}

func TestRepoInventoryComesFromTheRegistry(t *testing.T) {
	skill := strings.Join(strings.Fields(w079Doc(t, "skills", "polyforge", "SKILL.md")), " ")
	for _, rule := range []string{"repo inventory and clone URLs", "aihub project registry", "[workspace", "config.toml", "only placement source"} {
		if !strings.Contains(strings.ToLower(skill), strings.ToLower(rule)) {
			t.Fatalf("SKILL.md no longer teaches the registry rule: %q", rule)
		}
	}
	verbsDir := filepath.Join(v1Root(t), "skills", "polyforge", "verbs")
	ents, err := os.ReadDir(verbsDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range ents {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		raw, rerr := os.ReadFile(filepath.Join(verbsDir, e.Name()))
		if rerr != nil {
			t.Fatal(rerr)
		}
		if !strings.Contains(string(raw), "repos/") {
			continue
		}
		if !strings.Contains(string(raw), "registry") {
			t.Fatalf("%s routes repo paths but does not name the aihub registry as their source", e.Name())
		}
		if strings.Contains(string(raw), "`projects` section") {
			t.Fatalf("%s still teaches the retired yaml projects section", e.Name())
		}
	}
}

func TestNoRestartTeachingNearYamlMentions(t *testing.T) {
	root := v1Root(t)
	roots := []string{
		filepath.Join(root, "skills"),
		filepath.Join(root, "workflows"),
		filepath.Join(root, "docs", "design", "polyforge-vnext"),
		filepath.Join(root, "README.md"),
	}
	negations := []string{" no ", "not ", "never ", "without", "无需", "不用", "不需要", " without "}
	restarts := []string{"restart", "重启"}
	var hits []string
	for _, r := range roots {
		info, err := os.Stat(r)
		if err != nil {
			t.Fatal(err)
		}
		if !info.IsDir() {
			raw, rerr := os.ReadFile(r)
			if rerr != nil {
				t.Fatal(rerr)
			}
			w079ScanRestartLines(r, string(raw), restarts, negations, &hits)
			continue
		}
		err = filepath.WalkDir(r, func(path string, de os.DirEntry, werr error) error {
			if werr != nil {
				return werr
			}
			if de.IsDir() || (!strings.HasSuffix(path, ".md") && !strings.HasSuffix(path, ".sh")) {
				return nil
			}
			raw, rerr := os.ReadFile(path)
			if rerr != nil {
				return rerr
			}
			w079ScanRestartLines(path, string(raw), restarts, negations, &hits)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(hits) > 0 {
		t.Fatalf("docs teach a restart after project configuration edits — the note must be deleted, not honored (%d hits):\n%s", len(hits), strings.Join(hits, "\n"))
	}
}

func w079ScanRestartLines(path, text string, restarts, negations []string, hits *[]string) {
	for _, line := range strings.Split(text, "\n") {
		if !strings.Contains(line, "config.toml") {
			continue
		}
		hasRestart := false
		for _, r := range restarts {
			if strings.Contains(strings.ToLower(line), strings.ToLower(r)) {
				hasRestart = true
				break
			}
		}
		if !hasRestart {
			continue
		}
		negated := false
		for _, n := range negations {
			if strings.Contains(strings.ToLower(line), strings.ToLower(n)) {
				negated = true
				break
			}
		}
		if !negated {
			*hits = append(*hits, path+": "+strings.TrimSpace(line))
		}
	}
}

// ---------------------------------------------------------------------------
// Placement invariants.
// ---------------------------------------------------------------------------

func TestPlacementFollowsCliTomlOnly(t *testing.T) {
	inst := newV1Install(t)
	w113EnsureProject(t, inst, "acme-ops")
	wsX, wsY := t.TempDir(), t.TempDir()
	// The capsule lives under station state. Its frozen lane identifies the source workspace.
	for ws, marker := range map[string]string{wsX: "wrong workspace", wsY: "mapped workspace"} {
		lane := filepath.Join(ws, ".polyforge", "workflows", vehicleLane)
		w25e2eWrite(t, lane, "LANE.md", `---
format: 1
lane: `+vehicleLane+`
summary: `+marker+`
steps:
  - {id: fix, run: session, brief: fix.md}
  - {id: review, run: session, brief: review.md, back: [fix]}
---
Fix and review.
`)
		w25e2eWrite(t, lane, "fix.md", marker)
		w25e2eWrite(t, lane, "review.md", "Review the fix.")
	}
	cfg := w079Config(t, inst, fixtureHostChain, w113WS{key: wsX, projects: []string{"acme-ops"}}, w113WS{key: wsY, projects: []string{"e2e"}})
	before := string(w22Read(t, cfg))
	if err := fixtureProject(t, cfg, wsX, "e2e", map[string]any{}); err == nil || !strings.Contains(err.Error(), "e2e") {
		t.Fatalf("expected duplicate placement refusal naming the project: %v", err)
	}
	if string(w22Read(t, cfg)) != before {
		t.Fatal("duplicate placement changed the mapping")
	}
	d := w113SessionDaemon(t, inst, w113DOptConfig(cfg))
	d.start()
	wi := w113SessionWI(t, inst, "e2e", "placement follows config.toml only", envelopeVehicle())
	dir := w079Run(t, d, inst, "e2e", wi, fixtureHostChain, nil, nil)
	if got := gateRead(t, dir, "lane/fix.md"); got != "mapped workspace" {
		t.Fatalf("wrong workspace selected: frozen fix brief %q", got)
	}
	w079NoLeak(t, dir, "w079-drift-model", "wrong workspace")
}
