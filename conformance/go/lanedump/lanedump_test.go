package lanedump

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
)

const regen = "PF_WRITE_LANE_DUMPS=1 GOWORK=off go test ./conformance/go/lanedump (from the repository root)"

// The paths below are relative to the repository root, the directory the
// tests run in (enterRoot).
var (
	casesPath = filepath.Join("conformance", "golden", "workflows", "load-cases.json")
	dumpsPath = filepath.Join("conformance", "golden", "workflows", "load-dumps")
	funcsPath = filepath.Join("conformance", "tables", "workflow-func-vectors.json")
)

// enterRoot makes the repository root the working directory, so every lane
// path a dump carries is relative to it (the same in Go and TS).
func enterRoot(t *testing.T) {
	t.Helper()
	t.Chdir(filepath.Join("..", "..", ".."))
}

// fileSpec is one entry a synthetic case materializes: a text file, a
// binary file (base64), a symbolic link or an empty directory.
type fileSpec struct {
	Text    *string `json:"text,omitempty"`
	B64     string  `json:"b64,omitempty"`
	Symlink string  `json:"symlink,omitempty"`
	Dir     bool    `json:"dir,omitempty"`
	Delete  bool    `json:"delete,omitempty"`
}

// op is one read of a case: "load" (Load(dir)), "user" (LoadUser(dir,
// shared)) or "set" (LaneSet{Builtin, User}).
type op struct {
	Kind    string `json:"kind"`
	Dir     string `json:"dir,omitempty"`
	Shared  string `json:"shared,omitempty"`
	Builtin string `json:"builtin,omitempty"`
	User    string `json:"user,omitempty"`
}

// synthCase is one synthetic case: the files it lays out under a fresh
// root and the reads made there (paths relative to that root).
type synthCase struct {
	Name string `json:"name"`
	// Base, when set, is a directory of the repository copied in first
	// (its regular files, scripts/ directories and README.md left out):
	// the fuzz lays mutated files over a built-in tree.
	Base  string              `json:"base,omitempty"`
	Files map[string]fileSpec `json:"files"`
	Ops   []op                `json:"ops"`
}

// repoAbs is the repository root (the test binary starts in this package's
// directory).
var repoAbs, _ = filepath.Abs(filepath.Join("..", "..", ".."))

// copyTree copies the regular files under src into dst, leaving out every
// scripts/ directory and README.md (files no loader reads).
func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "scripts" {
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dst, rel), 0o755)
		}
		if !d.Type().IsRegular() || d.Name() == "README.md" {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dst, rel), raw, 0o644)
	})
}

type caseFile struct {
	Comment string      `json:"comment"`
	Cases   []synthCase `json:"cases"`
}

// materialize lays a case's files out under dir, in path order.
func materialize(dir string, files map[string]fileSpec) error {
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		f := files[p]
		full := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return err
		}
		switch {
		case f.Delete:
			if err := os.RemoveAll(full); err != nil {
				return err
			}
		case f.Dir:
			if err := os.MkdirAll(full, 0o755); err != nil {
				return err
			}
		case f.Symlink != "":
			if err := os.Symlink(f.Symlink, full); err != nil {
				return err
			}
		case f.Text != nil:
			if err := os.WriteFile(full, []byte(*f.Text), 0o644); err != nil {
				return err
			}
		default:
			raw, err := base64.StdEncoding.DecodeString(f.B64)
			if err != nil {
				return fmt.Errorf("%s: %w", p, err)
			}
			if err := os.WriteFile(full, raw, 0o644); err != nil {
				return err
			}
		}
	}
	return nil
}

// textRead is a rendered or read text by its length and sha256 (the
// definitions are long; the hash holds them byte for byte).
type textRead struct {
	Path   string `json:"path,omitempty"`
	Len    int    `json:"len"`
	SHA256 string `json:"sha256"`
	Error  string `json:"error"`
}

type skillRead struct {
	Path        string   `json:"path"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Commands    []string `json:"commands"`
	BodyLen     int      `json:"body_len"`
	BodySHA256  string   `json:"body_sha256"`
	Error       string   `json:"error"`
}

type stepDump struct {
	ID                 string         `json:"id"`
	YAMLPath           string         `json:"yaml_path"`
	KeyLines           map[string]int `json:"key_lines"`
	HubAllowed         []string       `json:"hub_allowed"`
	Heavy              bool           `json:"heavy"`
	HoldsMerge         bool           `json:"holds_merge"`
	DefinitionFile     string         `json:"definition_file"`
	DefinitionFrom     string         `json:"definition_from"`
	StepDefinitionPath string         `json:"step_definition_path"`
	ReadDefinition     textRead       `json:"read_definition"`
	RenderDefinition   textRead       `json:"render_definition"`
	SkillFile          string         `json:"skill_file"`
	SkillFrom          string         `json:"skill_from"`
	SkillPath          string         `json:"skill_path"`
	Skill              *skillRead     `json:"skill"`
	ReadSkill          *skillRead     `json:"read_skill"`
}

type laneDump struct {
	Op                 op                       `json:"op"`
	Errors             []workflow.ContractError `json:"errors"`
	LoadError          string                   `json:"load_error"`
	LanePresent        bool                     `json:"lane_present"`
	ContentHash        string                   `json:"content_hash"`
	Lane               *workflow.Lane           `json:"lane"`
	RequiresAcceptance bool                     `json:"requires_acceptance"`
	RetiredKeys        []string                 `json:"retired_keys"`
	KeyLines           map[string]int           `json:"key_lines"`
	Steps              []stepDump               `json:"steps"`
}

type setLane struct {
	Name     string   `json:"name"`
	Dir      string   `json:"dir"`
	Source   string   `json:"source"`
	Shadowed bool     `json:"shadowed"`
	Dump     laneDump `json:"dump"`
}

type resolved struct {
	Dir    string `json:"dir"`
	Source string `json:"source"`
	OK     bool   `json:"ok"`
}

type setLoad struct {
	Lane   string `json:"lane"`
	Source string `json:"source"`
	Error  string `json:"error"`
}

type setDump struct {
	Op                  op                  `json:"op"`
	Lanes               []setLane           `json:"lanes"`
	LanesError          string              `json:"lanes_error"`
	StepIDs             []string            `json:"step_ids"`
	StepIDsError        string              `json:"step_ids_error"`
	Skippable           []string            `json:"skippable"`
	HumanMergeable      []string            `json:"human_mergeable"`
	DeclaredParams      map[string][]string `json:"declared_params"`
	DeclaredParamsError string              `json:"declared_params_error"`
	Resolve             map[string]resolved `json:"resolve"`
	Load                map[string]setLoad  `json:"load"`
}

// registryKeys answers a key set's keys as RegistryDump lists them
// (`[<set> keys]`): the dump is the registry's one exported view.
func registryKeys(set string) []string {
	var out []string
	in := false
	for _, l := range strings.Split(workflow.RegistryDump(), "\n") {
		if strings.HasPrefix(l, "[") {
			in = l == "["+set+" keys]"
			continue
		}
		if in && l != "" {
			k, _, _ := strings.Cut(l, ": ")
			out = append(out, k)
		}
	}
	return out
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func hashOf(b []byte) (int, string) {
	sum := sha256.Sum256(b)
	return len(b), hex.EncodeToString(sum[:])
}

func skillOf(sk *workflow.Skill, err error) *skillRead {
	if err != nil {
		return &skillRead{Commands: nil, Error: err.Error()}
	}
	n, h := hashOf([]byte(sk.Body))
	return &skillRead{Path: sk.Path, Name: sk.Name, Description: sk.Description, Commands: sk.Commands, BodyLen: n, BodySHA256: h}
}

// dumpLane renders one loaded lane and its defects.
func dumpLane(o op, dir string, lane *workflow.Lane, errs []workflow.ContractError) laneDump {
	d := laneDump{Op: o, Errors: errs, LoadError: errText(workflow.AsLoadError(dir, errs)), Lane: lane,
		LanePresent:        workflow.LanePresent(filepath.Dir(dir), filepath.Base(dir)),
		ContentHash:        contentHashOf(dir),
		RequiresAcceptance: lane.RequiresAcceptance(), RetiredKeys: lane.RetiredKeys(), KeyLines: map[string]int{}, Steps: []stepDump{}}
	for _, k := range registryKeys("lane") {
		if n := lane.KeyLine(k); n > 0 {
			d.KeyLines[k] = n
		}
	}
	if lane == nil {
		return d
	}
	stepKeys := registryKeys("step")
	for i := range lane.Steps {
		s := &lane.Steps[i]
		sd := stepDump{ID: s.ID, YAMLPath: s.YAMLPath(), KeyLines: map[string]int{}, HubAllowed: s.HubAllowed(),
			Heavy: s.Resources.Heavy(), HoldsMerge: s.Resources.Holds(workflow.LockMerge),
			StepDefinitionPath: workflow.StepDefinitionPath(lane.Dir, s.ID)}
		for _, k := range stepKeys {
			if n := s.KeyLine(k); n > 0 {
				sd.KeyLines[k] = n
			}
		}
		sd.DefinitionFile, sd.DefinitionFrom = lane.DefinitionFile(s.ID)
		if def, err := workflow.ReadDefinition(lane.Dir, s.ID, s.Vars, s.Params); err != nil {
			sd.ReadDefinition.Error = err.Error()
		} else {
			sd.ReadDefinition.Path = def.Path
			sd.ReadDefinition.Len, sd.ReadDefinition.SHA256 = hashOf([]byte(def.Body))
		}
		if raw, err := workflow.RenderDefinition(lane.Dir, s.ID, s.Vars, s.Params); err != nil {
			sd.RenderDefinition.Error = err.Error()
		} else {
			sd.RenderDefinition.Len, sd.RenderDefinition.SHA256 = hashOf(raw)
		}
		if s.Skill != "" {
			sd.SkillFile, sd.SkillFrom = lane.SkillFile(s.Skill)
			sd.SkillPath = workflow.SkillPath(lane.Dir, s.Skill)
			sd.Skill = skillOf(lane.Skill(s.Skill))
			sd.ReadSkill = skillOf(workflow.ReadSkill(lane.Dir, s.Skill))
		}
		d.Steps = append(d.Steps, sd)
	}
	return d
}

// contentHashOf answers workflow.ContentHash over the regular files under
// dir ("" when the walk or a read fails).
func contentHashOf(dir string) string {
	var rels []string
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type().IsRegular() {
			rel, err := filepath.Rel(dir, p)
			if err != nil {
				return err
			}
			rels = append(rels, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		return ""
	}
	h, err := workflow.ContentHash(dir, rels)
	if err != nil {
		return ""
	}
	return h
}

func sortedSet(m map[string]bool) []string {
	out := []string{}
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// dumpSet renders a lane set's verdicts and step facts.
func dumpSet(o op) setDump {
	set := workflow.LaneSet{Builtin: o.Builtin, User: o.User}
	d := setDump{Op: o, Lanes: []setLane{}, Resolve: map[string]resolved{}, Load: map[string]setLoad{}, DeclaredParams: map[string][]string{}}
	lanes, err := set.Lanes()
	d.LanesError = errText(err)
	names := map[string]bool{"nope": true, "_shared": true, "": true, "a/b": true}
	for _, sl := range lanes {
		d.Lanes = append(d.Lanes, setLane{Name: sl.Name, Dir: sl.Dir, Source: sl.Source, Shadowed: sl.Shadowed,
			Dump: dumpLane(op{Kind: "set-lane", Dir: sl.Dir}, sl.Dir, sl.Lane, sl.Errors)})
		names[sl.Name] = true
	}
	ids, err := set.StepIDs()
	d.StepIDs, d.StepIDsError = sortedSet(ids), errText(err)
	sk, _ := set.SkippableSteps()
	d.Skippable = sortedSet(sk)
	hm, _ := set.HumanMergeableSteps()
	d.HumanMergeable = sortedSet(hm)
	dp, err := set.DeclaredParams()
	d.DeclaredParamsError = errText(err)
	for step, ps := range dp {
		d.DeclaredParams[step] = sortedSet(ps)
	}
	for name := range names {
		dir, source, ok := set.Resolve(name)
		d.Resolve[name] = resolved{Dir: dir, Source: source, OK: ok}
		lane, source, err := set.Load(name)
		sl := setLoad{Source: source, Error: errText(err)}
		if lane != nil {
			sl.Lane = lane.Name
		}
		d.Load[name] = sl
	}
	return d
}

// runOp answers one read's dump as encoding/json writes it.
func runOp(o op) (string, error) {
	var v any
	switch o.Kind {
	case "load":
		lane, errs := workflow.Load(o.Dir)
		v = dumpLane(o, o.Dir, lane, errs)
	case "user":
		lane, errs := workflow.LoadUser(o.Dir, o.Shared)
		v = dumpLane(o, o.Dir, lane, errs)
	case "set":
		v = dumpSet(o)
	default:
		return "", fmt.Errorf("unknown op kind %q", o.Kind)
	}
	raw, err := json.Marshal(v)
	return string(raw), err
}

// repoOps answers the reads of the repository's own lanes: every built-in
// lane, every WFC fixture, the built-in lane set and the user-lane fixture
// set.
func repoOps(t *testing.T) [][2]string {
	t.Helper()
	var out [][2]string
	for _, root := range []string{"workflows", filepath.Join("internal", "common", "workflow", "testdata", "bad")} {
		dirs, err := workflow.LaneDirs(root)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range dirs {
			out = append(out, [2]string{"repo/" + filepath.ToSlash(d), mustOp(t, op{Kind: "load", Dir: d})})
		}
	}
	user := filepath.Join("internal", "common", "workflow", "testdata", "user")
	out = append(out,
		[2]string{"repo/set/workflows", mustOp(t, op{Kind: "set", Builtin: "workflows"})},
		[2]string{"repo/set/user", mustOp(t, op{Kind: "set", Builtin: filepath.Join(user, "builtin"), User: filepath.Join(user, "lanes")})},
		[2]string{"repo/user/wfc-122", mustOp(t, op{Kind: "user", Dir: filepath.Join(user, "lanes", "wfc-122"), Shared: filepath.Join(user, "builtin", "_shared")})},
	)
	return out
}

func mustOp(t *testing.T, o op) string {
	t.Helper()
	s, err := runOp(o)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// synthOps materializes every case of cf under a fresh root and answers
// its reads (the working directory is that root while they run).
func synthOps(t *testing.T, cf caseFile) [][2]string {
	t.Helper()
	var out [][2]string
	for _, c := range cf.Cases {
		dir := filepath.Join(t.TempDir(), "root")
		if c.Base != "" {
			if err := copyTree(filepath.Join(repoAbs, c.Base), dir); err != nil {
				t.Fatalf("%s: %v", c.Name, err)
			}
		}
		if err := materialize(dir, c.Files); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		back, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chdir(dir); err != nil {
			t.Fatal(err)
		}
		for i, o := range c.Ops {
			s, err := runOp(o)
			if err != nil {
				t.Fatalf("%s#%d: %v", c.Name, i, err)
			}
			out = append(out, [2]string{fmt.Sprintf("%s#%d", c.Name, i), s})
		}
		if err := os.Chdir(back); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func readCases(t *testing.T, path string) caseFile {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (write it: node packages/pf-core/scripts/gen-lane-cases.ts)", err)
	}
	var cf caseFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		t.Fatal(err)
	}
	return cf
}

func lines(rows [][2]string) []byte {
	var b bytes.Buffer
	for _, r := range rows {
		b.WriteString(r[0])
		b.WriteByte('\t')
		b.WriteString(r[1])
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// goDiverges lists the cases the Go loader answers differently from the TS
// loader that records the dumps, with why; each must still differ (an entry
// whose case agrees again is stale and fails).
var goDiverges = map[string]string{
	"lane/description-nel#0": "U+0085 in a plain scalar: npm yaml (YAML 1.2) keeps it as content, yaml.v3 (YAML 1.1) folds it into a line break; dev.30 COMPAT took npm yaml's reading",
}

// syntaxCut replaces the words of every YAML syntax error a dump line
// carries — after its "yaml: ", to the end of the JSON string — with
// "<syntax error>": npm yaml words them since dev.30 COMPAT, yaml.v3 in its
// own words. The typed decoder's "yaml: unmarshal errors" is a port and stays
// whole.
func syntaxCut(line string) string {
	const mark = "yaml: "
	var b strings.Builder
	for {
		i := strings.Index(line, mark)
		if i < 0 {
			b.WriteString(line)
			return b.String()
		}
		b.WriteString(line[:i+len(mark)])
		line = line[i+len(mark):]
		if strings.HasPrefix(line, "unmarshal errors") {
			continue
		}
		j := 0
		for j < len(line) && line[j] != '"' {
			if line[j] == '\\' {
				j++
			}
			j++
		}
		b.WriteString("<syntax error>")
		line = line[min(j, len(line)):]
	}
}

// readDumps answers the recorded dumps by case: <case>.json under dir, one
// file per case so cases recorded side by side never share a file.
func readDumps(t *testing.T, dir string) map[string]string {
	t.Helper()
	want := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		name, ok := strings.CutSuffix(filepath.ToSlash(rel), ".json")
		if !ok {
			return fmt.Errorf("%s: not a <case>.json dump", p)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		want[name] = strings.TrimSuffix(string(raw), "\n")
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return want
}

// TestLaneDumpsAreCurrent holds the Go loader to the recorded dumps. Since
// dev.30 they are the TS loader's (packages/pf-core/test/workflow-dumps.test.ts
// records them with PF_RECORD_GOLDEN=1, a new case appended): every case
// the Go loader dumps is recorded and equal, case by case, its YAML syntax
// errors compared up to their "yaml: " (syntaxCut), goDiverges apart.
func TestLaneDumpsAreCurrent(t *testing.T) {
	if os.Getenv("PF_LANE_DUMP_IN") != "" {
		t.Skip("fuzz mode (TestLaneDumpFuzz)")
	}
	enterRoot(t)
	rows := repoOps(t)
	rows = append(rows, synthOps(t, readCases(t, casesPath))...)
	want := readDumps(t, dumpsPath)
	got := map[string]bool{}
	for _, r := range rows {
		got[r[0]] = true
		recorded, ok := want[r[0]]
		why, diverges := goDiverges[r[0]]
		switch {
		case !ok:
			t.Errorf("%s: no recorded dump (record it from TS: PF_RECORD_GOLDEN=1 node --conditions=source --test packages/pf-core/test/workflow-dumps.test.ts)", r[0])
		case diverges && syntaxCut(recorded) == syntaxCut(r[1]):
			t.Errorf("%s: Go agrees with TS again; drop it from goDiverges (%s)", r[0], why)
		case !diverges && syntaxCut(recorded) != syntaxCut(r[1]):
			t.Errorf("%s:\n  recorded: %s\n  go:       %s", r[0], recorded, r[1])
		}
	}
	for name := range want {
		if !got[name] {
			t.Errorf("%s: recorded, but no Go case dumps it", name)
		}
	}
}

// TestLaneDumpFuzz dumps the cases of PF_LANE_DUMP_IN into
// PF_LANE_DUMP_OUT (skipped without them).
func TestLaneDumpFuzz(t *testing.T) {
	in, outPath := os.Getenv("PF_LANE_DUMP_IN"), os.Getenv("PF_LANE_DUMP_OUT")
	if in == "" || outPath == "" {
		t.Skip("PF_LANE_DUMP_IN/PF_LANE_DUMP_OUT unset")
	}
	cf := readCases(t, in)
	got := lines(synthOps(t, cf))
	if err := os.WriteFile(outPath, got, 0o644); err != nil {
		t.Fatal(err)
	}
}
