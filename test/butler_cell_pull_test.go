// carries: packages/pf-cli/src/verbs/exec/verbs_daemon.ts, test/butler_cell_pull_test.go
package test

// butler_cell_pull_test.go: `pf ops pull` goes to the Cell the invocation
// resolves (--profile, else PF_PROFILE, else the cwd), observed through the
// real `pf` against one real Host serving two Cells on two real AIHubs.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// TestButlerOpsPullHonorsEnvCell: with PF_PROFILE naming a Cell and no
// --profile, the pull reaches that Cell, which maps the project; the default
// Cell maps no such project and would refuse it. An explicit --profile still
// wins over PF_PROFILE.
func TestButlerOpsPullHonorsEnvCell(t *testing.T) {
	def := newV1Install(t)
	alpha := newV1Install(t)
	w113EnsureProject(t, alpha, "alpha-only")
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 2, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 0, []w348WS{{path: t.TempDir(), projects: []string{"alpha-only"}}})
	h.start(30 * time.Second)

	out, code := h.pfEnv([]string{"PF_PROFILE=alpha"}, "", "--json", "ops", "pull", "--project", "alpha-only")
	if code != 0 {
		t.Fatalf("pf ops pull with PF_PROFILE=alpha: exit %d, want 0 — the pull must reach Cell alpha, which maps alpha-only (output %q)", code, out)
	}
	if strings.Contains(out, "DAEMON-400") {
		t.Fatalf("pf ops pull with PF_PROFILE=alpha answered DAEMON-400: %q", out)
	}
	start := strings.Index(out, "{")
	if start < 0 {
		t.Fatalf("pf --json ops pull printed no JSON object: %q", out)
	}
	var answer map[string]json.RawMessage
	if err := json.NewDecoder(strings.NewReader(out[start:])).Decode(&answer); err != nil {
		t.Fatalf("pf --json ops pull output does not parse as a JSON object: %v (%q)", err, out)
	}
	for _, key := range []string{"enqueued", "held"} {
		if _, ok := answer[key]; !ok {
			t.Fatalf("pf --json ops pull answer lacks %q: %q", key, out)
		}
	}

	// An explicit --profile wins over PF_PROFILE: the default Cell maps no alpha-only.
	out, code = h.pfEnv([]string{"PF_PROFILE=alpha"}, "", "--profile", "default", "--json", "ops", "pull", "--project", "alpha-only")
	if code == 0 {
		t.Fatalf("pf --profile default ops pull with PF_PROFILE=alpha: exit 0, want a refusal from the default Cell (output %q)", out)
	}
	if !strings.Contains(out, "DAEMON-400") || !strings.Contains(out, "maps no project") {
		t.Fatalf("pf --profile default ops pull: want DAEMON-400 \"maps no project\" from the default Cell, got %q", out)
	}
}
