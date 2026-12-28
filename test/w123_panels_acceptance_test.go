package test

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
)

type w123Page struct {
	Items []struct {
		ID string `json:"id"`
	} `json:"items"`
	Total      int     `json:"total"`
	NextCursor *string `json:"next_cursor"`
}

// The CLI refuses an unmapped project before any request.
func w123Cfg(t *testing.T) string {
	t.Helper()
	return mappingConfigPath(t, t.TempDir(), []string{v1Project})
}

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
	return runPfMixed(t, cmd)
}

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

func TestRecallBrowseFirstPage(t *testing.T) {
	inst := newV1Install(t)
	ids := w123Seed(t, inst, 25)
	page := w123Browse(t, inst, w123Cfg(t))
	got := w123IDs(page)
	if len(got) != 20 {
		t.Fatalf("a browse page without --limit = %d rows, want the default 20", len(got))
	}
	if page.Total != 25 {
		t.Fatalf("browse total = %d, want 25 (the whole project)", page.Total)
	}
	if page.NextCursor == nil || *page.NextCursor == "" {
		t.Fatalf("a 25-entry browse page of 20 must carry next_cursor (answer has none)")
	}
	if got[0] != ids[24] {
		t.Fatalf("default browse order = %s first, want the newest-updated memory %s", got[0], ids[24])
	}
}

func TestRecallBrowseWalkCursor(t *testing.T) {
	inst := newV1Install(t)
	ids := w123Seed(t, inst, 45)
	cfg := w123Cfg(t)
	first := w123Browse(t, inst, cfg)
	total := first.Total
	if total != 45 {
		t.Fatalf("browse total = %d, want 45", total)
	}
	seen := map[string]int{}
	var walk []string
	page := first
	for n := 0; n < 10; n++ {
		for _, id := range w123IDs(page) {
			seen[id]++
			walk = append(walk, id)
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		page = w123Browse(t, inst, cfg, "--after", *page.NextCursor)
	}
	if len(walk) != total {
		t.Fatalf("the walk returned %d entries, want exactly total=%d (no skip, no duplicate)", len(walk), total)
	}
	for _, id := range ids {
		if seen[id] != 1 {
			t.Fatalf("the walk saw %s %d times, want exactly once", id, seen[id])
		}
	}
}

func TestRecallBrowseSort(t *testing.T) {
	inst := newV1Install(t)
	m1 := w103Memory(t, inst, v1Project, "doc.note", "w123 sort one", "b1", nil, "project", nil)
	m2 := w103Memory(t, inst, v1Project, "doc.note", "w123 sort two", "b2", nil, "project", nil)
	m3 := w103Memory(t, inst, v1Project, "doc.note", "w123 sort three", "b3", nil, "project", nil)
	cfg := w123Cfg(t)
	w103Exec(t, w103DB(t, inst), `UPDATE memories SET created_at=?1 WHERE id=?2`, "2020-01-01T00:00:00Z", m3)
	if got := strings.Join(w123IDs(w123Browse(t, inst, cfg, "--sort", "updated")), ","); got != strings.Join([]string{m3, m2, m1}, ",") {
		t.Fatalf("--sort updated = %s, want newest-updated first %s", got, strings.Join([]string{m3, m2, m1}, ","))
	}
	if got := strings.Join(w123IDs(w123Browse(t, inst, cfg, "--sort", "created")), ","); got != strings.Join([]string{m2, m1, m3}, ",") {
		t.Fatalf("--sort created = %s, want creation-descending %s (the backdated entry last)", got, strings.Join([]string{m2, m1, m3}, ","))
	}
	out, code := w123Run(t, inst, cfg, nil, "recall", "--project", v1Project, "--sort", "asc")
	if code == 0 || !strings.Contains(out, "MEM-400") {
		t.Fatalf("--sort asc = exit %d %q, want aihub's MEM-400 refusal", code, out)
	}
	if !strings.Contains(out, "updated") || !strings.Contains(out, "created") {
		t.Fatalf("the MEM-400 refusal must name both legal sort values: %q", out)
	}
}

func TestRecallBrowseLimit(t *testing.T) {
	inst := newV1Install(t)
	w123Seed(t, inst, 25)
	cfg := w123Cfg(t)
	if n := len(w123IDs(w123Browse(t, inst, cfg, "--limit", "3"))); n != 3 {
		t.Fatalf("--limit 3 = %d rows, want 3", n)
	}
	if n := len(w123IDs(w123Browse(t, inst, cfg))); n != 20 {
		t.Fatalf("no --limit = %d rows, want 20", n)
	}
	// The server is unreachable, so a request would end in a connection error, not the range refusal.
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

func TestKeywordMixRefused(t *testing.T) {
	inst := newV1Install(t)
	w103Memory(t, inst, v1Project, "experience.debug", "w123 needle", "the w123needle retry lesson", nil, "project", nil)
	cfg := w123Cfg(t)
	for _, extra := range [][]string{{"--after", "cur-1"}, {"--sort", "created"}} {
		out, code := w123Run(t, inst, cfg, nil, append([]string{"recall", "--project", v1Project, "w123needle"}, extra...)...)
		if code == 0 || !strings.Contains(out, "MEM-400") {
			t.Fatalf("keyword + %v = exit %d %q, want MEM-400 (no keyword results)", extra, code, out)
		}
		if strings.Contains(out, "hit(s)") || strings.Contains(out, "w123 needle") {
			t.Fatalf("the mixed shape returned keyword results: %q", out)
		}
	}
	out, code := w123Run(t, inst, cfg, nil, "recall", "--project", v1Project, "w123needle")
	if code != 0 || !strings.Contains(out, "1 hit(s)") {
		t.Fatalf("a plain keyword recall must keep working: exit %d %q", code, out)
	}
}

func TestRecallAnyBrowseRefused(t *testing.T) {
	inst := newV1Install(t)
	// Unreachable server and no mapping: the refusal must come from flag validation, before either is used.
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
