package runtime

// d1f_vectors_test.go: the Go side of the TS port of the capsule scene
// (polyforge#286 dev.29 D1f, packages/pf-engine/src/runtime/scene). It runs
// a table of cases — lane trees, a capsule's prior content, a job — through
// the unexported materialize, materializeBundle, stageCheckedLane and
// sealReadOnly, and dumps the capsule tree they leave (path, kind, mode,
// size and sha256; the three timestamped JSON files as text with the
// timestamps blanked) plus the error text. The synthetic cases and Go's
// answers are pinned in conformance/tables/d1f-materialize.json, which
// packages/pf-engine/test/runtime-scene/vectors.test.ts replays.
//
// With PF_D1F_XVAL_SPEC=<cases.json> and PF_D1F_XVAL_OUT=<out.json> the
// test runs the given cases instead (a case may name an existing lane root
// in builtin_dir, e.g. the checkout's workflows/) and writes Go's results
// without comparing: the TS cross-check over the built-in lanes.
//
// Only the files this port writes are dumped: runtime-state/ keeps
// work-item.json, children.json and epic-resume.json; the other
// runtime-state files are the claim-time writes of other ports.

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/capsule"
	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
	"github.com/silgrid/polyforge/internal/polyforge/gitops"
)

var d1fVecPath = filepath.Join("..", "..", "..", "conformance", "tables", "d1f-materialize.json")

const d1fRegen = "PF_WRITE_D1F_VECTORS=1 GOWORK=off go test -count=1 -run TestD1FMaterializeVectors ./internal/polyforge/runtime (from the repository root)"

// d1fFile is one input entry: a file (text, or b64 for non-UTF-8 bytes), a
// directory or a symlink, with its permission bits (octal; default 0644 for
// a file, 0755 for a directory).
type d1fFile struct {
	Text    *string `json:"text,omitempty"`
	B64     string  `json:"b64,omitempty"`
	Dir     bool    `json:"dir,omitempty"`
	Symlink string  `json:"symlink,omitempty"`
	Mode    string  `json:"mode,omitempty"`
}

type d1fCase struct {
	Name string `json:"name"`
	// Op: materialize (the claim's whole materialize), bundle
	// (materializeBundle alone), stage (stageCheckedLane) or seal
	// (sealReadOnly over the capsule).
	Op         string             `json:"op"`
	Builtin    map[string]d1fFile `json:"builtin,omitempty"`
	BuiltinDir string             `json:"builtin_dir,omitempty"`
	// User is the workspace's user lane root (<ws>/.polyforge/workflows);
	// the workspace maps project "proj".
	User        map[string]d1fFile `json:"user,omitempty"`
	Capsule     map[string]d1fFile `json:"capsule,omitempty"`
	NoWorkflows bool               `json:"no_workflows,omitempty"`
	WI          string             `json:"wi"`
	Project     string             `json:"project"`
	Bundle      string             `json:"bundle"`
	Item        json.RawMessage    `json:"item,omitempty"`
	Repos       []api.ProjectRepo  `json:"repos,omitempty"`
	Prestage    bool               `json:"prestage,omitempty"`
	Result      *d1fResult         `json:"result,omitempty"`
}

type d1fResult struct {
	StageErr string     `json:"stage_err,omitempty"`
	Staged   []string   `json:"staged,omitempty"`
	Err      string     `json:"err,omitempty"`
	Tree     []d1fEntry `json:"tree"`
}

type d1fEntry struct {
	Path   string  `json:"path"`
	Kind   string  `json:"kind"`
	Mode   string  `json:"mode"`
	Size   int     `json:"size,omitempty"`
	SHA256 string  `json:"sha256,omitempty"`
	Text   *string `json:"text,omitempty"`
	Target string  `json:"target,omitempty"`
}

type d1fTable struct {
	Comment string    `json:"comment"`
	Cases   []d1fCase `json:"cases"`
}

func TestD1FMaterializeVectors(t *testing.T) {
	old := syscall.Umask(0o022)
	defer syscall.Umask(old)
	if spec := os.Getenv("PF_D1F_XVAL_SPEC"); spec != "" {
		raw, err := os.ReadFile(spec)
		if err != nil {
			t.Fatal(err)
		}
		var cases []d1fCase
		if err := json.Unmarshal(raw, &cases); err != nil {
			t.Fatal(err)
		}
		for i := range cases {
			res := runD1FCase(t, cases[i])
			cases[i].Result = &res
		}
		writeD1FJSON(t, os.Getenv("PF_D1F_XVAL_OUT"), cases)
		return
	}
	if os.Getenv("PF_WRITE_D1F_VECTORS") == "1" {
		cases := d1fSyntheticCases(t)
		for i := range cases {
			res := runD1FCase(t, cases[i])
			cases[i].Result = &res
		}
		writeD1FJSON(t, d1fVecPath, d1fTable{
			Comment: "Go's answers for the capsule scene port (polyforge#286 D1f); regenerate: " + d1fRegen,
			Cases:   cases,
		})
		return
	}
	raw, err := os.ReadFile(d1fVecPath)
	if err != nil {
		t.Fatalf("%v (regenerate: %s)", err, d1fRegen)
	}
	var tab d1fTable
	if err := json.Unmarshal(raw, &tab); err != nil {
		t.Fatal(err)
	}
	if len(tab.Cases) == 0 {
		t.Fatalf("no cases in %s", d1fVecPath)
	}
	for _, c := range tab.Cases {
		got := runD1FCase(t, c)
		want, _ := json.Marshal(c.Result)
		have, _ := json.Marshal(got)
		if string(want) != string(have) {
			t.Errorf("case %s drifted from the pinned vector (regenerate: %s)\nwant %s\n got %s", c.Name, d1fRegen, want, have)
		}
	}
}

func writeD1FJSON(t *testing.T, path string, v any) {
	t.Helper()
	var b strings.Builder
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}
}

// runD1FCase lays the case's trees out under a fresh root and runs its op.
func runD1FCase(t *testing.T, c d1fCase) d1fResult {
	t.Helper()
	root := t.TempDir()
	builtin := filepath.Join(root, "builtin")
	if c.BuiltinDir != "" {
		builtin = c.BuiltinDir
	} else {
		d1fLay(t, builtin, c.Builtin)
	}
	ws := filepath.Join(root, "ws")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	d1fLay(t, filepath.Join(ws, ".polyforge", "workflows"), c.User)
	capDir := filepath.Join(root, "capsules", c.WI)
	d1fLay(t, capDir, c.Capsule)
	r, _, _ := newTestRuntime(t, newFakeHub(), &scriptedSpawner{})
	r.cfg.Mapping = mappingFor(ws)
	r.cfg.WorkflowsDir = builtin
	if c.NoWorkflows {
		r.cfg.WorkflowsDir = ""
	}
	var item *api.WorkItem
	if len(c.Item) > 0 && string(c.Item) != "null" {
		item = &api.WorkItem{}
		if err := json.Unmarshal(c.Item, item); err != nil {
			t.Fatal(err)
		}
	}
	j := &job{
		wi: c.WI, project: c.Project, bundleName: c.Bundle, capsuleDir: capDir,
		item: item, repos: c.Repos,
		git: gitops.Opts{WorkItemID: c.WI, CapsuleDir: capDir, GitDir: filepath.Join(root, "git", c.WI+".git")},
	}
	norm := func(err error) string {
		if err == nil {
			return ""
		}
		return d1fNormalize(err.Error(), root, builtin)
	}
	var res d1fResult
	stage := func() bool {
		st, err := r.stageCheckedLane(c.WI, c.Project, c.Bundle)
		if err != nil {
			res.StageErr = norm(err)
			return false
		}
		j.lane = st
		if st != nil && c.Op == "stage" {
			for rel, raw := range st.files {
				sum := sha256.Sum256(raw)
				res.Staged = append(res.Staged, rel+" "+hex.EncodeToString(sum[:]))
			}
			sort.Strings(res.Staged)
		}
		return true
	}
	switch c.Op {
	case "stage":
		stage()
	case "materialize", "bundle":
		if c.Prestage && !stage() {
			break
		}
		var err error
		if c.Op == "materialize" {
			err = r.materialize(context.Background(), j)
		} else {
			err = r.materializeBundle(j)
		}
		res.Err = norm(err)
	case "seal":
		res.Err = norm(sealReadOnly(capDir))
	default:
		t.Fatalf("case %s: unknown op %q", c.Name, c.Op)
	}
	res.Tree = d1fDump(t, capDir, c.Op == "seal")
	// a sealed tree must stay removable by the temp-dir cleanup
	_ = filepath.Walk(capDir, func(p string, info os.FileInfo, err error) error {
		if err == nil && info.IsDir() {
			_ = os.Chmod(p, 0o755)
		}
		return nil
	})
	return res
}

var d1fScratchRe = regexp.MustCompile(regexp.QuoteMeta(os.TempDir()) + `/pf-lane-[A-Za-z0-9]+`)

// d1fNormalize blanks the run's own paths in a text: the case root, the
// lane root and a pre-claim scratch directory.
func d1fNormalize(s, root, builtin string) string {
	s = strings.ReplaceAll(s, builtin, "<builtin>")
	s = strings.ReplaceAll(s, root, "<root>")
	return d1fScratchRe.ReplaceAllString(s, "<scratch>")
}

// d1fLay writes a tree; modes are set explicitly (umask-independent).
func d1fLay(t *testing.T, base string, tree map[string]d1fFile) {
	t.Helper()
	paths := make([]string, 0, len(tree))
	for p := range tree {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var dirs []string
	for _, rel := range paths {
		f := tree[rel]
		p := filepath.Join(base, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		mode := func(def os.FileMode) os.FileMode {
			if f.Mode == "" {
				return def
			}
			m, err := strconv.ParseUint(f.Mode, 8, 32)
			if err != nil {
				t.Fatal(err)
			}
			return os.FileMode(m)
		}
		switch {
		case f.Dir:
			if err := os.MkdirAll(p, 0o755); err != nil {
				t.Fatal(err)
			}
			dirs = append(dirs, p)
		case f.Symlink != "":
			if err := os.Symlink(f.Symlink, p); err != nil {
				t.Fatal(err)
			}
		default:
			var raw []byte
			if f.Text != nil {
				raw = []byte(*f.Text)
			} else {
				var err error
				if raw, err = base64.StdEncoding.DecodeString(f.B64); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(p, raw, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(p, mode(0o644)); err != nil {
				t.Fatal(err)
			}
		}
	}
	// directory modes last (deepest first), so a read-only one still took its children
	for i := len(dirs) - 1; i >= 0; i-- {
		rel, _ := filepath.Rel(base, dirs[i])
		f := tree[filepath.ToSlash(rel)]
		m := os.FileMode(0o755)
		if f.Mode != "" {
			v, _ := strconv.ParseUint(f.Mode, 8, 32)
			m = os.FileMode(v)
		}
		if err := os.Chmod(dirs[i], m); err != nil {
			t.Fatal(err)
		}
	}
}

var d1fStampRe = regexp.MustCompile(`"(created_at|updated_at|completed_at)": "[^"]*"`)

// d1fDump lists the capsule tree this port writes (all of it for a seal).
func d1fDump(t *testing.T, capDir string, all bool) []d1fEntry {
	t.Helper()
	out := []d1fEntry{}
	if _, err := os.Lstat(capDir); err != nil {
		return out
	}
	keep := map[string]bool{"runtime-state/work-item.json": true, "runtime-state/children.json": true, "runtime-state/epic-resume.json": true}
	stamped := map[string]bool{"capsule.json": true, "runtime-state/work-item.json": true, RelMaterializeMarker: true}
	err := filepath.Walk(capDir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if p == capDir {
			return nil
		}
		rel, _ := filepath.Rel(capDir, p)
		rel = filepath.ToSlash(rel)
		if !all && strings.HasPrefix(rel, "runtime-state/") && !keep[rel] {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		e := d1fEntry{Path: rel, Mode: fmt.Sprintf("%04o", info.Mode().Perm())}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			e.Kind = "symlink"
			e.Target, _ = os.Readlink(p)
		case info.IsDir():
			e.Kind = "dir"
		default:
			e.Kind = "file"
			raw, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			e.Size = len(raw)
			if stamped[rel] && utf8.Valid(raw) {
				s := d1fStampRe.ReplaceAllString(string(raw), `"$1": "<ts>"`)
				e.Text = &s
				e.Size = 0
			} else {
				sum := sha256.Sum256(raw)
				e.SHA256 = hex.EncodeToString(sum[:])
			}
		}
		out = append(out, e)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// d1fCapture reads a tree written by the workflowtest helpers into the
// table's input form.
func d1fCapture(t *testing.T, base string) map[string]d1fFile {
	t.Helper()
	out := map[string]d1fFile{}
	err := filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
		if err != nil || p == base {
			return err
		}
		rel, _ := filepath.Rel(base, p)
		rel = filepath.ToSlash(rel)
		mode := fmt.Sprintf("%04o", info.Mode().Perm())
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, _ := os.Readlink(p)
			out[rel] = d1fFile{Symlink: target}
		case info.IsDir():
			if mode != "0755" {
				out[rel] = d1fFile{Dir: true, Mode: mode}
			}
		default:
			raw, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			f := d1fFile{}
			if mode != "0644" {
				f.Mode = mode
			}
			if utf8.Valid(raw) {
				s := string(raw)
				f.Text = &s
			} else {
				f.B64 = base64.StdEncoding.EncodeToString(raw)
			}
			out[rel] = f
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func d1fText(s string, mode ...string) d1fFile {
	f := d1fFile{Text: &s}
	if len(mode) > 0 {
		f.Mode = mode[0]
	}
	return f
}

// d1fSyntheticCases builds the pinned cases' inputs.
func d1fSyntheticCases(t *testing.T) []d1fCase {
	t.Helper()
	// the demo built-in root: a lane with prose, a fragment var and a CRLF
	// step definition; a shared tree with a step, a script and the
	// script's unit tests (left out of every snapshot)
	demo := func() map[string]d1fFile {
		dir := pristineBundle(t)
		for rel, body := range map[string]string{
			"_shared/steps/deliver.md":         workflowtest.Definition("deliver"),
			"_shared/scripts/gate.py":          "print('gate')\n",
			"_shared/scripts/tests/test_x.py":  "assert True\n",
			"_shared/scripts/tests/data/f.txt": "fixture\n",
			"_shared/scripts/testsuite.txt":    "kept: only scripts/tests is left out\n",
		} {
			p := filepath.Join(dir, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chmod(filepath.Join(dir, "_shared", "scripts", "gate.py"), 0o755); err != nil {
			t.Fatal(err)
		}
		return d1fCapture(t, dir)
	}
	// a second lane whose steps fall back on the shared tree
	withShared := func() map[string]d1fFile {
		tree := demo()
		dir := t.TempDir()
		workflowtest.WriteLaneUnchecked(t, dir, "two-step", "steps:\n  - { id: plan }\n  - { id: deliver }\n")
		_ = os.Remove(filepath.Join(dir, "two-step", "steps", "deliver.md"))
		for k, v := range d1fCapture(t, dir) {
			tree[k] = v
		}
		return tree
	}
	user := func() map[string]d1fFile {
		dir := t.TempDir()
		workflowtest.WriteLaneUnchecked(t, dir, "mine", "steps:\n  - { id: draft }\n  - { id: deliver }\n")
		_ = os.Remove(filepath.Join(dir, "mine", "steps", "deliver.md"))
		return d1fCapture(t, dir)
	}
	broken := func() map[string]d1fFile {
		tree := demo()
		dir := t.TempDir()
		workflowtest.WriteLaneUnchecked(t, dir, "broken", "steps:\n  - { id: a }\n  - { id: a }\n")
		for k, v := range d1fCapture(t, dir) {
			tree[k] = v
		}
		return tree
	}
	// a lane without a steps/ directory: its one step's definition is the shared one
	noSteps := func() map[string]d1fFile {
		tree := demo()
		dir := t.TempDir()
		workflowtest.WriteLaneUnchecked(t, dir, "empty", "steps:\n  - { id: close }\n")
		_ = os.RemoveAll(filepath.Join(dir, "empty", "steps"))
		for rel, body := range map[string]string{"empty/README.md": "# no steps dir\n", "empty/notes/a.md": "a\n", "_shared/steps/close.md": workflowtest.Definition("close")} {
			p := filepath.Join(dir, filepath.FromSlash(rel))
			_ = os.MkdirAll(filepath.Dir(p), 0o755)
			_ = os.WriteFile(p, []byte(body), 0o644)
		}
		for k, v := range d1fCapture(t, dir) {
			tree[k] = v
		}
		return tree
	}
	item := func(extra string) json.RawMessage {
		base := `{"id":"wi_v1","slug":"proj#7","seq":7,"project":"proj","goal":"ship the <thing> & more","content":"body\nline 2","status":"queued","priority":"high","labels":["a","b"],"attrs":{"k":"v"}`
		return json.RawMessage(base + extra + "}")
	}
	contract4 := "---\nname: demo-bundle\ndescription: an old snapshot\nsteps:\n  - id: step\n---\n\n# old\n"
	gitignoreNow := capsule.GitignoreContent + gitignoreSyncLine
	return []d1fCase{
		{Name: "demo-fresh", Op: "materialize", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Item: item("")},
		{Name: "demo-prestaged", Op: "materialize", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Item: item(""), Prestage: true},
		{Name: "demo-torn", Op: "materialize", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Item: item(""), Capsule: map[string]d1fFile{
			"workflows/demo-bundle/steps/stale.md": d1fText("stale\n", "0444"),
			"workflows/demo-bundle/workflow.yaml":  d1fText("contract: 1\nname: demo-bundle\ndescription: vandalized\nsteps:\n  - { id: step }\n"),
			"workflows/_rendered/gone.md":          d1fText("gone\n", "0444"),
			"workflows/_shared/old.md":             d1fText("old\n"),
			"workflows/other-lane/keep.md":         d1fText("another lane's tree stays\n"),
			"sync/materialized.json":               d1fText(`{"bundle_name":"demo-bundle","targets":["workflows/gone.md"]}`, "0444"),
			".gitignore":                           d1fText("/repos/\n", "0600"),
			"capsule.json":                         d1fText(`{"work_item_id":"wi_old","repos":{}}`),
			"runtime-state/work-item.json":         d1fText(`{"id":"wi_old"}`),
		}},
		{Name: "gitignore-current-kept", Op: "materialize", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Item: item(""), Capsule: map[string]d1fFile{
			".gitignore": d1fText(gitignoreNow, "0600"),
		}},
		{Name: "kept-contract", Op: "bundle", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Capsule: map[string]d1fFile{
			"workflows/demo-bundle/workflow.md":   d1fText(contract4),
			"workflows/demo-bundle/steps/step.md": d1fText(workflowtest.Definition("step")),
		}},
		{Name: "kept-contract-materialize", Op: "materialize", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle", Item: item(""), Capsule: map[string]d1fFile{
			"workflows/demo-bundle/workflow.yaml": d1fText("contract: 9\nname: demo-bundle\ndescription: from the future\nsteps:\n  - { id: step }\n"),
		}},
		{Name: "shared-fallback", Op: "materialize", Builtin: withShared(), WI: "wi_v2", Project: "proj", Bundle: "two-step", Item: item("")},
		{Name: "user-lane", Op: "materialize", Builtin: demo(), User: user(), WI: "wi_v3", Project: "proj", Bundle: "mine", Item: item(""), Prestage: true},
		{Name: "user-lane-unmapped", Op: "bundle", Builtin: demo(), User: user(), WI: "wi_v4", Project: "other", Bundle: "mine"},
		{Name: "user-lane-unmapped-stage", Op: "stage", Builtin: demo(), User: user(), WI: "wi_v4", Project: "other", Bundle: "mine"},
		{Name: "user-lane-stage", Op: "stage", Builtin: demo(), User: user(), WI: "wi_v3", Project: "proj", Bundle: "mine"},
		{Name: "shared-not-bundle", Op: "bundle", Builtin: demo(), WI: "wi_v5", Project: "proj", Bundle: "_shared"},
		{Name: "shared-not-bundle-stage", Op: "stage", Builtin: demo(), WI: "wi_v5", Project: "proj", Bundle: "_shared"},
		{Name: "missing-lane-stage", Op: "stage", Builtin: demo(), WI: "wi_v6", Project: "proj", Bundle: "nope"},
		{Name: "missing-lane-bundle", Op: "bundle", Builtin: demo(), WI: "wi_v6", Project: "proj", Bundle: "nope"},
		{Name: "broken-lane-stage", Op: "stage", Builtin: broken(), WI: "wi_v7", Project: "proj", Bundle: "broken"},
		{Name: "broken-lane-bundle", Op: "bundle", Builtin: broken(), WI: "wi_v7", Project: "proj", Bundle: "broken"},
		{Name: "demo-stage", Op: "stage", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: "demo-bundle"},
		{Name: "unbound-stage", Op: "stage", Builtin: demo(), WI: "wi_v1", Project: "proj", Bundle: ""},
		{Name: "no-steps", Op: "materialize", Builtin: noSteps(), WI: "wi_v8", Project: "proj", Bundle: "empty", Item: item("")},
		{Name: "no-workflows-dir", Op: "materialize", NoWorkflows: true, WI: "wi_v9", Project: "proj", Bundle: "demo-bundle", Item: item("")},
		{Name: "item-variants", Op: "materialize", Builtin: demo(), WI: "wi_v10", Project: "proj", Bundle: "demo-bundle",
			Item: json.RawMessage(`{"id":"wi_v10","slug":"","seq":1,"project":"proj","goal":"ünïcode —   <b>","content":null,"status":"queued","priority":"","milestone":"m<1>&","labels":null,"attrs":{"b":1,"a":{"z":[1,2.5,"x"]},"html":"<x>&","big":1e21,"neg":-0.5,"t":true,"n":null}}`)},
		{Name: "repo-recorded-without-url", Op: "materialize", Builtin: demo(), WI: "wi_v12", Project: "proj", Bundle: "demo-bundle", Item: item(""), Capsule: map[string]d1fFile{
			"capsule.json": d1fText(`{"work_item_id":"wi_v12","repos":{"zeta":"abc","alpha":"def"}}`),
		}},
		{Name: "repo-unsafe-name", Op: "materialize", Builtin: demo(), WI: "wi_v13", Project: "proj", Bundle: "demo-bundle", Item: item(""),
			Repos: []api.ProjectRepo{{Name: "../escape", URL: "file:///nowhere"}}},
		{Name: "repo-control-name", Op: "materialize", Builtin: demo(), WI: "wi_v14", Project: "proj", Bundle: "demo-bundle", Item: item(""),
			Repos: []api.ProjectRepo{{Name: "a\x7fb\tc", URL: "file:///nowhere"}}},
		{Name: "seal-modes", Op: "seal", WI: "wi_v15", Capsule: map[string]d1fFile{
			"a644":           d1fText("a\n"),
			"b755":           d1fText("b\n", "0755"),
			"c600":           d1fText("c\n", "0600"),
			"d700":           d1fText("d\n", "0700"),
			"e640":           d1fText("e\n", "0640"),
			"f200":           d1fText("f\n", "0200"),
			"sub":            {Dir: true, Mode: "0700"},
			"sub/deep":       {Dir: true, Mode: "0750"},
			"sub/deep/x":     d1fText("x\n", "0666"),
			"sub/link":       {Symlink: "../a644"},
			"sub/dangling":   {Symlink: "/nonexistent/target"},
			"bin/.hidden.sh": d1fText("#!/bin/sh\n", "0775"),
			"empty":          {Dir: true, Mode: "0777"},
		}},
	}
}

// TestD1FExportChain writes, into PF_D1F_EXPORT_OUT, an exported v0.2
// capsule chain made by Go's own pause path (the shape adopt consumes) and
// Go's answers to adopting it, for the TS adopt tests
// (packages/pf-engine/test/runtime-scene/adopt.test.ts): the installed lane
// set (lanes/), the task repo's origin (origin/), chain.bundle, and
// meta.json — the chain head, the carried task head and WIP commit, the
// StageAdopt answer, and the tree of the commit the claim's graft published
// over the staged head.
func TestD1FExportChain(t *testing.T) {
	out := os.Getenv("PF_D1F_EXPORT_OUT")
	if out == "" {
		t.Skip("PF_D1F_EXPORT_OUT names the directory the TS adopt tests read")
	}
	setGitIdentity(t)
	lanes := filepath.Join(out, "lanes")
	workflowtest.WriteLane(t, lanes, adoptLane, "steps:\n  - { id: build }\n  - { id: review }\n")
	origin := filepath.Join(out, "origin")
	gitOut(t, "init", "-q", "-b", "main", origin)
	if err := os.WriteFile(filepath.Join(origin, "hello.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitOut(t, "-C", origin, "add", ".")
	gitOut(t, "-C", origin, "commit", "-q", "-m", "init")
	repos := []api.ProjectRepo{{Name: adoptRepo, URL: "file://" + origin}}

	hub := newFakeHub()
	r, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r.cfg.WorkflowsDir = lanes
	hub.mu.Lock()
	hub.reposFor = map[string][]api.ProjectRepo{adoptOld: repos, adoptNew: repos}
	hub.status[adoptNew] = api.StatusQueued
	hub.mu.Unlock()
	startRunning(t, r, adoptOld)
	j := r.jobOf(adoptOld)
	if j == nil {
		t.Fatal("no job of the exported work item")
	}
	repo := filepath.Join(j.capsuleDir, capsule.DirRepos, adoptRepo)
	if err := os.WriteFile(filepath.Join(repo, "work.txt"), []byte("the build step's commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitOut(t, "-C", repo, "add", "work.txt")
	gitOut(t, "-C", repo, "commit", "-q", "-m", "build work")
	taskHead := gitOut(t, "-C", repo, "rev-parse", "HEAD")
	if err := os.WriteFile(filepath.Join(repo, "wip.txt"), []byte("left uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ex := map[string]any{
		"capsule_id": "cap_" + adoptOld, "work_item_id": adoptOld,
		"current_step": "review", "workflow_status": "running", "version": 7,
		"steps": map[string]any{"build": map[string]any{"status": "done"}, "review": map[string]any{"status": "in_progress"}},
	}
	blob, _ := json.MarshalIndent(ex, "", "  ")
	if err := os.WriteFile(filepath.Join(j.capsuleDir, filepath.FromSlash(capsule.ExecutionJSON)), blob, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := r.Stop(context.Background(), adoptOld, protocol.FinishPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	bare := filepath.Join(hub.capsuleRepoBase, adoptOld+".git")
	bundle := filepath.Join(out, "chain.bundle")
	head := hubMain(t, bare)
	wip := gitOut(t, "--git-dir="+bare, "rev-parse", "refs/pf-wip/"+adoptRepo)
	gitOut(t, "--git-dir="+bare, "bundle", "create", bundle, "--all")

	// Go's own adoption: the staging answer and the graft the claim publishes
	r2, _, _ := newTestRuntime(t, hub, &scriptedSpawner{})
	r2.cfg.WorkflowsDir = lanes
	info, err := r2.StageAdopt(context.Background(), newItem(""), bundle)
	if err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	startRunning(t, r2, adoptNew)
	bare2 := filepath.Join(hub.capsuleRepoBase, adoptNew+".git")
	graft := ""
	for _, line := range strings.Split(gitOut(t, "--git-dir="+bare2, "rev-list", "--first-parent", "--parents", "refs/heads/main"), "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[1] == head {
			graft = f[0]
		}
	}
	if graft == "" {
		t.Fatalf("no commit over the staged head %s on the adopting hub repo", head)
	}
	infoJSON, _ := json.Marshal(info)
	meta := map[string]any{
		"bundle": bundle, "head": head, "task_head": taskHead, "wip": wip,
		"origin": "file://" + origin, "lanes": lanes, "lane": adoptLane, "repo": adoptRepo,
		"old": adoptOld, "new": adoptNew,
		"stage_info":      json.RawMessage(infoJSON),
		"graft_tree":      gitOut(t, "--git-dir="+bare2, "rev-parse", graft+"^{tree}"),
		"graft_execution": gitOut(t, "--git-dir="+bare2, "show", graft+":"+capsule.ExecutionJSON),
	}
	writeD1FJSON(t, filepath.Join(out, "meta.json"), meta)
}
