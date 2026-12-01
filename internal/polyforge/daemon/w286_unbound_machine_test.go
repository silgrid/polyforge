package daemon

// w286_unbound_machine_test.go (polyforge#286, owner ruling 2026-12-01):
// every Cell of a machine unbound is a legal state — `pf daemon ensure`
// admits it (only a machine with no Cell to serve is refused), and the
// daemon serves every unbound Cell's data plane with its execution plane
// closed. On an unbound Cell the placement verbs (recall, remember, file
// create) send an explicit --project through the Host's data-plane proxy
// to the AIHub, which decides; AIHub's refusal comes back as-is. Without
// --project they — and queue — refuse locally saying the Cell is unbound,
// and nothing reaches the AIHub. Driven end to end: the real `cli.Run`
// over a real Host socket to a REAL aihub server (w359's rig).

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/supervisor"
)

// TestW286EnsureStartsWithEveryCellUnbound: a machine whose default Cell
// and named Cell both carry a connection and no [workspace] mapping is
// admitted by the launch plan; under the container supervisor ensure
// answers 0, and on the host path it goes on to the next check (the
// workflows dir) instead of refusing for the mapping.
func TestW286EnsureStartsWithEveryCellUnbound(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", t.TempDir())
	dir := t.TempDir()
	sock := filepath.Join(dir, "d.sock")
	host := w20EnsureConfig(t, dir, "cli.toml", "server = \"http://127.0.0.1:1\"\napi_key = \"kd\"\ndaemon_socket = \""+sock+"\"\n")
	w20EnsureConfig(t, dir, "cli-alpha.toml", "server = \"http://127.0.0.1:2\"\napi_key = \"ka\"\n")
	p, err := planEnsure(host, "", time.Second)
	if err != nil {
		t.Fatalf("planEnsure: %v", err)
	}
	if p.refuse != nil {
		t.Fatalf("the plan refuses a machine every Cell of is unbound: %v", p.refuse)
	}

	marker := filepath.Join(dir, ".containerenv")
	if err := os.WriteFile(marker, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	old := supervisor.ContainerMarkerFiles
	supervisor.ContainerMarkerFiles = []string{marker}
	t.Cleanup(func() { supervisor.ContainerMarkerFiles = old })
	t.Setenv(supervisor.MarkerEnv, supervisor.MarkerContainerValue)
	var out, errb bytes.Buffer
	if code := Main([]string{"ensure", "--config", host, "--timeout", "1s"}, nil, &out, &errb); code != 0 {
		t.Fatalf("container ensure, every Cell unbound: exit %d stderr %q, want 0", code, errb.String())
	}

	t.Setenv(supervisor.MarkerEnv, "")
	t.Setenv("PATH", t.TempDir()) // no tmux: nothing may start here
	out.Reset()
	errb.Reset()
	absent := filepath.Join(dir, "absent")
	if code := Main([]string{"ensure", "--config", host, "--timeout", "1s", "--workflows-dir", absent}, nil, &out, &errb); code != 1 || !strings.Contains(errb.String(), "workflows dir") || strings.Contains(errb.String(), "[workspace") {
		t.Fatalf("host ensure, every Cell unbound: exit %d stderr %q, want the workflows-dir refusal (the mapping is no gate)", code, errb.String())
	}
}

// TestW286UnboundCellServesPlacementVerbs: the Host's one Cell is
// unbound (execution disabled, no workspace configured); recall, remember
// and file create with --project reach the real AIHub and succeed;
// a project AIHub refuses comes back as AIHub's answer, never a local
// mapping refusal; without --project each of them and queue refuse
// locally, nothing sent.
func TestW286UnboundCellServesPlacementVerbs(t *testing.T) {
	hub, sees, _, key := newW359AIHub(t)
	th := w359HostMapped(t, hub.URL, key, false)

	raw, err := th.client("").Status()
	if err != nil {
		t.Fatalf("GET /status: %v", err)
	}
	var st cli.StatusResponse
	if err := json.Unmarshal(raw, &st); err != nil || st.ExecutionDisabled != execDisabledNoWorkspace {
		t.Fatalf("the unbound Cell's /status = %s, want execution_disabled %q", raw, execDisabledNoWorkspace)
	}

	hubSaw := func(prefix string) int {
		n := 0
		for _, l := range sees.snapshot() {
			if strings.HasPrefix(l, prefix) {
				n++
			}
		}
		return n
	}

	const memo = "w286 unbound cell memory"
	if code, out, errOut := runW359CLI(t, th.sock, "remember", "--project", "workbench", "--type", "fact.note", memo); code != 0 || !strings.Contains(out, "stored ") {
		t.Fatalf("remember --project on an unbound Cell: exit %d out %q stderr %q", code, out, errOut)
	}
	if code, out, errOut := runW359CLI(t, th.sock, "recall", "--project", "workbench", "unbound"); code != 0 || !strings.Contains(out, "1 hit(s)") {
		t.Fatalf("recall --project on an unbound Cell: exit %d out %q stderr %q, want the memory just stored", code, out, errOut)
	}
	const goal = "w286 filed from an unbound Cell"
	if code, out, errOut := runW359CLI(t, th.sock, "file", "create", "--project", "workbench", "--goal", goal); code != 0 || !strings.Contains(out, goal) {
		t.Fatalf("file create --project on an unbound Cell: exit %d out %q stderr %q", code, out, errOut)
	}

	// a project AIHub does not know: AIHub's refusal, as-is
	before := hubSaw("POST /api/v1/memories")
	code, _, errOut := runW359CLI(t, th.sock, "remember", "--project", "w286ghost", "--type", "fact.note", "x")
	if code != 1 || strings.Contains(errOut, "unbound") || strings.Contains(errOut, "is not mapped") {
		t.Fatalf("remember of a project AIHub refuses: exit %d stderr %q, want AIHub's answer", code, errOut)
	}
	if hubSaw("POST /api/v1/memories") != before+1 {
		t.Fatalf("the refused remember never reached the AIHub — it was refused locally: %q", errOut)
	}

	n := len(sees.snapshot())
	for _, argv := range [][]string{
		{"recall", "unbound"},
		{"remember", "--type", "fact.note", "x"},
		{"file", "create", "--goal", "no project"},
		{"queue"},
	} {
		verb := argv[0]
		if verb == "file" {
			verb = "file create"
		}
		code, _, errOut := runW359CLI(t, th.sock, argv...)
		if code != 1 || !strings.Contains(errOut, verb+": --project is required — this Cell is unbound") {
			t.Fatalf("pf %v on an unbound Cell: exit %d stderr %q, want the unbound refusal", argv, code, errOut)
		}
	}
	if got := sees.snapshot(); len(got) != n {
		t.Fatalf("the local refusals still reached the AIHub: %v", got[n:])
	}
	t.Logf("the real AIHub server received:\n  %s", strings.Join(sees.snapshot(), "\n  "))
}
