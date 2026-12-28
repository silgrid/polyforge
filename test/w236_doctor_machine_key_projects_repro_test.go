package test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// The README's flow leaves a machine key: global role writer, maintainer of the project. Doctor must pass with
// it, so its project read must not require the global admin role.
func TestDoctorProjectsWithTheMachineKey(t *testing.T) {
	inst := newV1Install(t)

	// The user `pf users create --user-type machine` makes: without --role its global role is writer.
	raw, err := inst.client.CreateUser(aihubclient.UserCreateRequest{
		DisplayName: "smoke-machine",
		UserType:    "machine",
	})
	if err != nil {
		t.Fatalf("create the machine user: %v", err)
	}
	var user struct {
		ID   string `json:"id"`
		Role string `json:"role"`
	}
	if err := json.Unmarshal(raw, &user); err != nil || user.ID == "" {
		t.Fatalf("machine user answer: %v (%s)", err, raw)
	}
	if user.Role != "writer" {
		t.Fatalf("w236 premise: the flow's machine user must carry the CLI default writer role (no --role in the flow); got %q", user.Role)
	}

	raw, err = inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: user.ID})
	if err != nil {
		t.Fatalf("mint the machine key: %v", err)
	}
	var key struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &key); err != nil || key.Plain == "" {
		t.Fatalf("machine key answer: %v (%s)", err, raw)
	}

	// Only an admin or a project maintainer may register a machine, so the README's flow makes this grant.
	members := []aihubclient.ProjectMember{{UserID: user.ID, Role: "maintainer"}}
	if _, err := inst.client.PatchProject(v1Project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatalf("grant the machine user the maintainer role on %s: %v", v1Project, err)
	}

	// If this read fails, the setup is broken and the two rows below would fail for the wrong reason.
	machine := aihubclient.New(inst.url, key.Plain)
	if _, err := machine.ReadyQueueRaw(v1Project); err != nil {
		t.Fatalf("the machine key must read %s's ready queue (the daemon's own fetch): %v", v1Project, err)
	}

	home := t.TempDir()
	ws := filepath.Join(home, "polyforge-workspace")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	// Doctor reads the hub through the station's proxy on the Cell's connection, here the machine key.
	cfg := fixtureConfigPath(home)
	d := w113NewDaemon(t, inst, w113DOptConfig(cfg), w113DOptHome(home))
	hub := fixtureHub(inst.url, key.Plain)
	hub["user_id"] = user.ID
	fixtureConfig(t, cfg, map[string]any{"socket": d.sock}, map[string]map[string]any{"default": hub},
		map[string]map[string]any{ws: fixtureWorkspace("default", v1Project)})
	d.start()
	defer d.stop()

	// The exit code is not judged: other rows may fail on this scratch machine.
	var out, errb strings.Builder
	c := exec.Command(inst.pfPath, "--json", "--config", cfg, "doctor")
	c.Env = w236DoctorEnv(home, os.Getenv("PATH"))
	c.Stdout, c.Stderr = &out, &errb
	if err := c.Run(); err != nil {
		t.Logf("pf --json doctor exited non-zero (another row may fail on this machine): %v\nstderr: %s", err, errb.String())
	}
	var rep struct {
		OK     bool `json:"ok"`
		Checks []struct {
			Name   string `json:"name"`
			Status string `json:"status"`
			Detail string `json:"detail"`
		} `json:"checks"`
	}
	if err := json.Unmarshal([]byte(out.String()), &rep); err != nil {
		t.Fatalf("pf --json doctor must emit the checks document; observed:\n%s\nstderr: %s\nerror: %v", out.String(), errb.String(), err)
	}
	row := func(name string) (string, string) {
		for _, ch := range rep.Checks {
			if ch.Name == name {
				return ch.Status, ch.Detail
			}
		}
		return "", ""
	}

	// A pass here means a 401/403 in the two rows is an auth answer, not an outage.
	if st, detail := row("server reach"); st != "pass" {
		t.Fatalf("w236 control: aihub must answer (server reach pass); got status %q, detail %q", st, detail)
	}

	st, detail := row("aihub projects")
	if st != "pass" {
		t.Fatalf("w236: the aihub projects row must pass with the flow's own machine key (writer role, maintainer of %s) — the project read must not require the global admin role; got status %q, detail %q", v1Project, st, detail)
	}
	st, detail = row("auth")
	if st != "pass" {
		t.Fatalf("w236: the auth row must pass with the flow's own machine key — the same reads prove the credential; got status %q, detail %q", st, detail)
	}
}

// Without the PF_* and POLYFORGE_* of a step agent: `pf` refuses most verbs inside a workflow step, where this
// suite may run.
func w236DoctorEnv(home, pathDir string) []string {
	var out []string
	for _, kv := range os.Environ() {
		k := strings.SplitN(kv, "=", 2)[0]
		switch k {
		case "TMUX", "TMUX_PANE", "HOME", "TMUX_TMPDIR", "PATH", "XDG_CONFIG_HOME",
			"PI_CODING_AGENT_DIR", "CLAUDE_CONFIG_DIR", "POLYFORGE_HARNESS_ROOT", "POLYFORGE_OPERATOR_AGENT_DIR",
			"POLYFORGE_MACHINE_ID", "POLYFORGE_DISPLAY_NAME", "XDG_DATA_HOME", "XDG_STATE_HOME":
			continue
		}
		if strings.HasPrefix(k, "PF_") || strings.HasPrefix(k, "POLYFORGE_") {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "HOME="+home, "XDG_CONFIG_HOME="+filepath.Join(home, ".config"), "PATH="+pathDir)
}
