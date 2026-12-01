package cli

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// help_extensions_test.go: polyforge#229 — `pf help extensions` is a
// one-line-per-item index of the user extension points, each line naming
// the docs/extending.md subsection that owns it; `pf help` lists the
// topic; doctor's config failures point at the same place.

// extendingSubsections answers the `### ` headings of
// docs/extending.md (the extension-point index page), in order.
func extendingSubsections(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "extending.md"))
	if err != nil {
		t.Fatalf("read docs/extending.md: %v", err)
	}
	var subs []string
	for _, line := range strings.Split(string(raw), "\n") {
		if s, ok := strings.CutPrefix(line, "### "); ok {
			subs = append(subs, s)
		}
	}
	return subs
}

func TestHelpExtensionsIndexesTheExtendingSubsections(t *testing.T) {
	code, stdout, stderr := runPf(t, map[string]string{}, "help", "extensions")
	if code != 0 {
		t.Fatalf("pf help extensions exited %d; stderr=%s stdout=%s", code, stderr, stdout)
	}
	lines := strings.Split(strings.TrimRight(stdout, "\n"), "\n")
	if len(lines) < 2 || !strings.Contains(lines[0], `docs/extending.md`) {
		t.Fatalf("want a header naming docs/extending.md then the items:\n%s", stdout)
	}
	item := regexp.MustCompile(`^  \S.*\S\s+docs/extending\.md › (.+)$`)
	guide := regexp.MustCompile(`^Daily-use guide: docs/user-guide\.md$`)
	var got []string
	guideSeen := false
	for _, l := range lines[1:] {
		if m := item.FindStringSubmatch(l); m != nil {
			got = append(got, m[1])
			continue
		}
		if guide.MatchString(l) {
			guideSeen = true
			continue
		}
		t.Fatalf("index line %q is not `<extension point>  docs/extending.md › <subsection>` or the daily-use guide pointer:\n%s", l, stdout)
	}
	if !guideSeen {
		t.Fatalf("the extensions index must name the daily-use guide (docs/user-guide.md, polyforge#241):\n%s", stdout)
	}
	want := extendingSubsections(t)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("help index subsections %q, want exactly the docs/extending.md subsections %q (one line each, same order)", got, want)
	}
	// polyforge#243/#250, the summarize line names the
	// cli.toml table and all of its keys
	if !strings.Contains(stdout, "cli.toml [summarize] models, language, interval_sec") || !strings.Contains(stdout, `cli.toml [memory_policy."<path>".<entry>]`) {
		t.Fatalf("the index does not name summarize.language and summarize.interval_sec:\n%s", stdout)
	}
	// workflow contract 4 removed the step attrs configuration (its
	// docs/extending.md subsection with it,/#488); the step tier catalog
	// added one back (polyforge#143): 10 items
	if len(want) != 10 {
		t.Fatalf("docs/extending.md has %d subsections %q, want the 10 inventory items", len(want), want)
	}
}

func TestHelpRegistryListsTheExtensionsTopic(t *testing.T) {
	code, stdout, _ := runPf(t, map[string]string{}, "help")
	if code != 0 {
		t.Fatalf("pf help exited %d", code)
	}
	if !regexp.MustCompile(`Topics \(pf help <topic>\):\n  extensions\s+\S`).MatchString(stdout) {
		t.Fatalf("pf help does not list the extensions topic under Topics:\n%s", stdout)
	}
	// verb help and the unknown-name answer are unchanged
	if code, stdout, _ := runPf(t, map[string]string{}, "help", "submit"); code != 0 || !strings.HasPrefix(stdout, "usage: ") {
		t.Fatalf("pf help submit: exit %d %q", code, stdout)
	}
	if code, stdout, _ := runPf(t, map[string]string{}, "help", "nosuch"); code != 2 || !strings.Contains(stdout, `unknown command "nosuch"`) {
		t.Fatalf("pf help nosuch: exit %d %q", code, stdout)
	}
}

func TestDoctorConfigFailuresPointAtExtending(t *testing.T) {
	const hint = `docs/extending.md (pf help extensions)`
	t.Run("workspace mapping", func(t *testing.T) {
		srv := aiSever(t, &reqRecorder{}, nil, 0, "")
		env := doctorServerConfig(t, srv.URL, "k", "", "polyforge")
		// the mapped workspace is gone: the shared validator refuses it
		// (an unbound Cell only warns, polyforge#286)
		if err := os.RemoveAll(filepath.Join(filepath.Dir(env["XDG_CONFIG_HOME"]), "ws-polyforge")); err != nil {
			t.Fatal(err)
		}
		_, _, doc := doctorStatus(t, env, "--json", "doctor")
		if st, detail := doctorFind(t, doc, "workspace mapping"); st != "fail" || !strings.Contains(detail, hint) {
			t.Fatalf("mapping fail detail lacks the Extending pointer: %s %q", st, detail)
		}
	})
	t.Run("workspace yaml", func(t *testing.T) {
		wf := t.TempDir()
		writeLane(t, wf, "autopilot", "steps:\n  - { id: fix }\n")
		mux := http.NewServeMux()
		mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"machine_id":"m-y","workflows_dir":"`+wf+`","jobs":[],"queue":{}}`)
		})
		sock := newFakeDaemon(t, mux)
		srv := aiSever(t, &reqRecorder{}, map[string]bool{"polyforge": true}, 0, "")
		env := doctorServerConfig(t, srv.URL, "k", sock, "polyforge")
		yaml := filepath.Join(filepath.Dir(env["XDG_CONFIG_HOME"]), "ws-polyforge", ".polyforge.yaml")
		if err := os.WriteFile(yaml, []byte("steps:\n  polyforge:\n    fix: { models: [c] }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, _, doc := doctorStatus(t, env, "--json", "doctor")
		if st, detail := doctorFind(t, doc, "workspace yaml"); st != "fail" || !strings.Contains(detail, hint) {
			t.Fatalf("yaml fail detail lacks the Extending pointer: %s %q", st, detail)
		}
		// a passing yaml carries no pointer
		if err := os.WriteFile(yaml, []byte("steps:\n  polyforge:\n    fix: { models: [pi:b] }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, _, doc = doctorStatus(t, env, "--json", "doctor")
		if st, detail := doctorFind(t, doc, "workspace yaml"); st != "pass" || strings.Contains(detail, hint) {
			t.Fatalf("passing yaml: %s %q", st, detail)
		}
	})
}
