package test

// `pf recall` with no query browses a project: the arguments go to AIHub as given, and a bad --limit or --any is
// refused before any request.

import (
	"encoding/json"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// w123Page is the browse answer's passthrough shape.
type w123Page struct {
	Items []struct {
		ID string `json:"id"`
	} `json:"items"`
	Total      int     `json:"total"`
	NextCursor *string `json:"next_cursor"`
}

// w123Cfg writes the human-path config.toml mapping the CLI needs for a
// mapped project (the human path refuses an unmapped project locally).
func w123Cfg(t *testing.T) string {
	t.Helper()
	return mappingConfigPath(t, t.TempDir(), []string{v1Project})
}

// w123Run runs the REAL pf CLI once and answers combined output + exit
// code (no assertion: several scenarios pin refusals by exit code/text).
func w123Run(t *testing.T, inst *v1Install, cfg string, extraEnv []string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", cfg}, args...)...)
	env := make([]string, 0, len(os.Environ())+4)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "PF_SERVER=") || strings.HasPrefix(kv, "PF_API_KEY=") ||
			strings.HasPrefix(kv, "PF_USER_ID=") || strings.HasPrefix(kv, "PF_DAEMON_SOCKET=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "PF_SERVER="+inst.url, "PF_API_KEY="+inst.adminKey, "PF_USER_ID=usr_root")
	env = append(env, extraEnv...)
	cmd.Env = env
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), code
}

// w123Browse runs `pf --json recall` and decodes the passthrough page.
func w123Browse(t *testing.T, inst *v1Install, cfg string, args ...string) w123Page {
	t.Helper()
	out, code := w123Run(t, inst, cfg, nil, append([]string{"--json", "recall", "--project", v1Project}, args...)...)
	if code != 0 {
		t.Fatalf("pf recall %v: exit %d: %s", args, code, out)
	}
	var page w123Page
	if err := json.Unmarshal([]byte(out), &page); err != nil {
		t.Fatalf("recall --json answer is not the browse page: %v (%s)", err, out)
	}
	return page
}

func w123IDs(page w123Page) []string {
	ids := make([]string, 0, len(page.Items))
	for _, it := range page.Items {
		ids = append(ids, it.ID)
	}
	return ids
}

func w123Seed(t *testing.T, inst *v1Install, n int) []string {
	t.Helper()
	ids := make([]string, 0, n)
	for i := 1; i <= n; i++ {
		ids = append(ids, w103Memory(t, inst, v1Project, "doc.note",
			"w123 browse row", "w123 browse body", nil, "project", nil))
	}
	return ids
}

func TestRecallBrowsePassesItsArguments(t *testing.T) {
	inst := newV1Install(t)
	var ids []string
	for _, title := range []string{"w123 one", "w123 two", "w123 three"} {
		ids = append(ids, w103Memory(t, inst, v1Project, "doc.note", title, "the w123needle lesson", nil, "project", nil))
	}
	cfg := w123Cfg(t)
	w103Exec(t, w103DB(t, inst), `UPDATE memories SET created_at=?1 WHERE id=?2`, "2020-01-01T00:00:00Z", ids[2])
	order := func(page w123Page, want ...int) {
		t.Helper()
		var names []string
		for _, i := range want {
			names = append(names, ids[i])
		}
		if got := w123IDs(page); !slices.Equal(got, names) || page.Total != 3 {
			t.Fatalf("browse = %v of %d, want %v of 3", got, page.Total, names)
		}
	}
	_, api, _ := w103Browse(t, inst, inst.adminKey, "project="+v1Project+"&limit=2")
	first := w123Browse(t, inst, cfg, "--limit", "2")
	order(first, 2, 1)
	if first.NextCursor == nil || api.NextCursor == nil || *first.NextCursor != *api.NextCursor || api.Items[0].ID != ids[2] {
		t.Fatalf("the CLI's page is not the API's: %+v, %+v", first, api)
	}
	last := w123Browse(t, inst, cfg, "--limit", "2", "--after", *first.NextCursor)
	order(last, 0)
	if last.NextCursor != nil {
		t.Fatalf("a cursor past the last page: %q", *last.NextCursor)
	}
	order(w123Browse(t, inst, cfg, "--sort", "updated"), 2, 1, 0)
	order(w123Browse(t, inst, cfg, "--sort", "created"), 1, 0, 2)

	for _, c := range []struct {
		args []string
		says string
	}{{[]string{"--sort", "asc"}, "created"}, {[]string{"w123needle", "--after", "cur-1"}, ""}, {[]string{"w123needle", "--sort", "created"}, ""}} {
		out, code := w123Run(t, inst, cfg, nil, append([]string{"recall", "--project", v1Project}, c.args...)...)
		if code == 0 || !strings.Contains(out, "MEM-400") || !strings.Contains(out, c.says) || strings.Contains(out, "hit(s)") {
			t.Fatalf("recall %v = exit %d %q, want AIHub's MEM-400", c.args, code, out)
		}
	}
	if out, code := w123Run(t, inst, cfg, nil, "recall", "--project", v1Project, "w123needle"); code != 0 || !strings.Contains(out, "3 hit(s)") {
		t.Fatalf("a plain keyword recall: exit %d %q", code, out)
	}
}

// TestRecallBrowseLimit: R4.
func TestRecallBrowseLimit(t *testing.T) {
	inst := newV1Install(t)
	w123Seed(t, inst, 25)
	cfg := w123Cfg(t)
	if n := len(w123IDs(w123Browse(t, inst, cfg, "--limit", "3"))); n != 3 {
		t.Fatalf("--limit 3 = %d rows, want 3", n)
	}
	// No --limit asks for 20 (R1 pins the value; this pins it again on a
	// second, fresh call so the default is not request-order luck).
	if n := len(w123IDs(w123Browse(t, inst, cfg))); n != 20 {
		t.Fatalf("no --limit = %d rows, want 20", n)
	}
	// Out-of-range limits are refused LOCALLY: the server address is
	// unreachable, so a request would fail with a connection error instead
	// of the 1..200 refusal.
	unreachable := []string{"PF_SERVER=http://127.0.0.1:1"}
	for _, bad := range []string{"0", "201", "-4"} {
		out, code := w123Run(t, inst, cfg, unreachable, "recall", "--project", v1Project, "--limit", bad)
		if code == 0 {
			t.Fatalf("--limit %s must be refused; it succeeded: %q", bad, out)
		}
		if !strings.Contains(out, "1..200") {
			t.Fatalf("--limit %s refusal = %q, want the local 1..200 bound message", bad, out)
		}
		if strings.Contains(strings.ToLower(out), "connection refused") || strings.Contains(out, "dial") {
			t.Fatalf("--limit %s was checked only after a request: %q", bad, out)
		}
	}
}

// TestRecallAnyBrowseRefused: R6.
func TestRecallAnyBrowseRefused(t *testing.T) {
	inst := newV1Install(t)
	// The server is unreachable and no mapping exists: the refusal must
	// happen at flag validation, before either the config read or a request.
	out, code := w123Run(t, inst, hermeticConfigPath(t), []string{"PF_SERVER=http://127.0.0.1:1"},
		"recall", "--project", v1Project, "--any")
	if code == 0 {
		t.Fatalf("--any with no query must be refused locally; it succeeded: %q", out)
	}
	if !strings.Contains(out, "--any") && !strings.Contains(out, "human") {
		t.Fatalf("the refusal must name --any / the browse human path: %q", out)
	}
	if strings.Contains(strings.ToLower(out), "connection refused") || strings.Contains(out, "no [workspace] mapping") {
		t.Fatalf("--any was validated only after config/network access: %q", out)
	}
}

// w123TaskRow decodes one `/task/list` row by id.
func w123TaskRow(t *testing.T, raw, id string) map[string]any {
	t.Helper()
	var doc struct {
		Tasks []map[string]any `json:"tasks"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatalf("pf task list --json answer is not a {tasks:[...]} document: %v (%s)", err, raw)
	}
	for _, row := range doc.Tasks {
		if row["id"] == id {
			return row
		}
	}
	t.Fatalf("the list misses the seeded task %s: %s", id, raw)
	return nil
}
