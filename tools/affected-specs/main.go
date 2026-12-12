// Command affected-specs answers which of the desktop page's Playwright
// specs (apps/desktop/test/**/*.spec.ts) a change reaches, so a check after a
// merge, or a light verification, runs those specs instead of none or all.
//
//	go run ./tools/affected-specs [-C dir] [-why] [-run] [path ...]
//	go run ./tools/affected-specs [-C dir] [-why] [-run] -base <rev>
//
// The changed paths are the arguments, else git diff <rev> HEAD with -base,
// else the paths of the scope engine's own report
// (workflows/_shared/scripts/verify-scope --json), so a scoped_command= line
// sees the very diff the scoped tier saw. A spec is selected when a changed
// path
//
//   - is the spec itself, or a runner file every spec runs under
//     (apps/desktop/playwright.config.ts, apps/desktop/test/serve-fixture.mjs);
//   - matches a glob of the spec's opening carries: declaration;
//   - lies in the spec's import closure: relative and @polyforge/* imports
//     (static, dynamic, re-exports, require) followed transitively, and a
//     fixture page a file names by string (<name>.html beside it) followed
//     through its script and style tags. The closure stops at the page's own
//     entry, so a spec that opens the whole app reaches a shared file by its
//     carries: or its name, never by the app's entry importing everything;
//   - is a source file under apps/desktop/src whose name is distinctive (a
//     PascalCase component, or a stem with a hyphen) and that name stands as
//     a word in the spec or a test file of its closure.
//
// The output is one repository-relative spec path per line, sorted; -why
// adds each spec's first reason after a tab. -run runs the selected specs
// with the page's Playwright (npx playwright test <specs> in apps/desktop),
// installing the workspace's dependencies first when node_modules is absent;
// with none selected it says so and runs nothing. It reads the checkout and
// never writes to it. Exit 0 on success, 1 when the paths cannot be read or
// the run fails, 2 on a usage error.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// The suite: the app whose Playwright runs the specs, where they live, and
// the files every spec runs under.
const (
	appDir  = "apps/desktop"
	testDir = "apps/desktop/test"
	srcDir  = "apps/desktop/src/"
)

var runnerFiles = []string{"apps/desktop/playwright.config.ts", "apps/desktop/test/serve-fixture.mjs"}

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("affected-specs", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("C", ".", "the checkout to read")
	base := fs.String("base", "", "the changed paths are git diff <rev> HEAD")
	why := fs.Bool("why", false, "print each spec's first reason after a tab")
	doRun := fs.Bool("run", false, "run the selected specs with the page's Playwright")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *base != "" && fs.NArg() > 0 {
		fmt.Fprintln(stderr, "affected-specs: -base and explicit paths exclude each other")
		return 2
	}
	root, err := gitOut(*dir, "rev-parse", "--show-toplevel")
	if err != nil {
		fmt.Fprintln(stderr, "affected-specs:", err)
		return 1
	}
	root = strings.TrimSpace(root)
	var changed []string
	switch {
	case fs.NArg() > 0:
		changed = fs.Args()
	case *base != "":
		out, err := gitOut(root, "diff", "--name-only", "--no-renames", *base, "HEAD")
		if err != nil {
			fmt.Fprintln(stderr, "affected-specs:", err)
			return 1
		}
		changed = strings.Fields(out)
	default:
		if changed, err = scopePaths(root); err != nil {
			fmt.Fprintln(stderr, "affected-specs:", err)
			return 1
		}
	}
	sel, err := Select(root, changed)
	if err != nil {
		fmt.Fprintln(stderr, "affected-specs:", err)
		return 1
	}
	specs := make([]string, 0, len(sel))
	for s := range sel {
		specs = append(specs, s)
	}
	sort.Strings(specs)
	for _, s := range specs {
		if *why {
			fmt.Fprintf(stdout, "%s\t%s\n", s, sel[s])
		} else {
			fmt.Fprintln(stdout, s)
		}
	}
	if !*doRun {
		return 0
	}
	if len(specs) == 0 {
		fmt.Fprintln(stdout, "affected-specs: no spec is affected; nothing to run")
		return 0
	}
	return runSpecs(root, specs, stdout, stderr)
}

// scopePaths reads the changed paths from the scope engine's JSON report.
func scopePaths(root string) ([]string, error) {
	cmd := exec.Command("python3", "-B", filepath.Join(root, "workflows/_shared/scripts/verify-scope"), "--json")
	cmd.Dir = root
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("verify-scope --json: %v: %s", err, strings.TrimSpace(errb.String()))
	}
	var rep struct {
		Base  string   `json:"base"`
		Paths []string `json:"paths"`
	}
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		return nil, fmt.Errorf("verify-scope --json: %v", err)
	}
	// Without a base the report lists no diff: answering "nothing affected"
	// would pass a change unseen.
	if rep.Base == "" {
		return nil, errors.New("verify-scope resolved no diff base; name the paths or -base")
	}
	return rep.Paths, nil
}

func runSpecs(root string, specs []string, stdout, stderr io.Writer) int {
	if _, err := os.Stat(filepath.Join(root, "node_modules")); err != nil {
		install := exec.Command("npm", "ci", "--prefer-offline")
		install.Dir, install.Stdout, install.Stderr = root, stdout, stderr
		// The specs drive the page in a browser; the desktop shell's own
		// binary is not needed for them.
		install.Env = append(os.Environ(), "ELECTRON_SKIP_BINARY_DOWNLOAD=1")
		if err := install.Run(); err != nil {
			fmt.Fprintln(stderr, "affected-specs: npm ci:", err)
			return 1
		}
	}
	args := []string{"playwright", "test"}
	for _, s := range specs {
		args = append(args, strings.TrimPrefix(s, appDir+"/"))
	}
	cmd := exec.Command("npx", args...)
	cmd.Dir, cmd.Stdout, cmd.Stderr = filepath.Join(root, appDir), stdout, stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintln(stderr, "affected-specs: playwright:", err)
		return 1
	}
	return 0
}

// Select answers the specs the changed paths reach, each with its first
// reason.
func Select(root string, changed []string) (map[string]string, error) {
	specs, err := listSpecs(root)
	if err != nil {
		return nil, err
	}
	ch := map[string]bool{}
	for _, p := range changed {
		if p = strings.TrimPrefix(path.Clean(filepath.ToSlash(p)), "./"); p != "" && p != "." {
			ch[p] = true
		}
	}
	sel := map[string]string{}
	for _, r := range runnerFiles {
		if ch[r] {
			for _, s := range specs {
				sel[s] = "runner " + r
			}
			return sel, nil
		}
	}
	g := &graph{root: root, pkgs: workspacePackages(root), seen: map[string][]string{}}
	words := map[string]*regexp.Regexp{}
	for p := range ch {
		if strings.HasPrefix(p, srcDir) {
			if stem := distinctiveStem(p); stem != "" {
				words[p] = regexp.MustCompile(`(^|[^A-Za-z0-9_])` + regexp.QuoteMeta(stem) + `($|[^A-Za-z0-9_])`)
			}
		}
	}
	for _, s := range specs {
		if r := g.reason(s, ch, words); r != "" {
			sel[s] = r
		}
	}
	return sel, nil
}

func (g *graph) reason(spec string, ch map[string]bool, words map[string]*regexp.Regexp) string {
	if ch[spec] {
		return "changed"
	}
	text, err := os.ReadFile(filepath.Join(g.root, spec))
	if err != nil {
		return ""
	}
	for _, glob := range carries(string(text)) {
		re := globRegexp(glob)
		for _, p := range sortedKeys(ch) {
			if re.MatchString(p) {
				return "carries " + glob + " (" + p + ")"
			}
		}
	}
	closure := g.closure(spec)
	for _, f := range closure {
		if ch[f] {
			return "imports " + f
		}
	}
	for _, p := range sortedKeys(words) {
		for _, f := range closure {
			if !strings.HasPrefix(f, testDir+"/") {
				continue
			}
			b, err := os.ReadFile(filepath.Join(g.root, f))
			if err == nil && words[p].Match(b) {
				return "names " + p + " (" + f + ")"
			}
		}
	}
	return ""
}

func listSpecs(root string) ([]string, error) {
	var specs []string
	err := filepath.WalkDir(filepath.Join(root, testDir), func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && d.Name() == "node_modules" {
			return filepath.SkipDir
		}
		if !d.IsDir() && strings.HasSuffix(d.Name(), ".spec.ts") {
			rel, _ := filepath.Rel(root, p)
			specs = append(specs, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("listing %s: %v", testDir, err)
	}
	sort.Strings(specs)
	return specs, nil
}

// distinctiveStem answers a file name that can stand for its file in prose:
// a PascalCase component or a hyphenated stem; "" for a common word.
func distinctiveStem(p string) string {
	base := path.Base(p)
	stem := strings.TrimSuffix(base, path.Ext(base))
	if stem == "" {
		return ""
	}
	if c := stem[0]; c >= 'A' && c <= 'Z' {
		return stem
	}
	if strings.Contains(stem, "-") {
		return stem
	}
	return ""
}

var carriesLine = regexp.MustCompile(`^\s*(?://|#|\*)\s*carries:(.*)$`)

// carries answers the globs of the opening comment block's carries: lines,
// the scope engine's declaration form.
func carries(text string) []string {
	var globs []string
	inBlock := false
	for _, line := range strings.Split(text, "\n") {
		t := strings.TrimSpace(line)
		switch {
		case inBlock:
			if strings.Contains(t, "*/") {
				inBlock = false
			}
		case t == "" || strings.HasPrefix(t, "//") || strings.HasPrefix(t, "#"):
		case strings.HasPrefix(t, "/*"):
			inBlock = !strings.Contains(t, "*/")
		default:
			return globs
		}
		if m := carriesLine.FindStringSubmatch(line); m != nil {
			globs = append(globs, strings.FieldsFunc(m[1], func(r rune) bool { return r == ',' || r == ' ' || r == '\t' })...)
		}
	}
	return globs
}

// globRegexp is the scope engine's shell-case glob: * crosses /, ? is one
// character, [...] a class.
func globRegexp(glob string) *regexp.Regexp {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(glob); i++ {
		switch c := glob[i]; c {
		case '*':
			b.WriteString(".*")
		case '?':
			b.WriteString(".")
		case '[':
			if end := strings.IndexByte(glob[i+1:], ']'); end >= 0 {
				cls := glob[i+1 : i+1+end]
				if strings.HasPrefix(cls, "!") {
					cls = "^" + cls[1:]
				}
				b.WriteString("[" + cls + "]")
				i += end + 1
				continue
			}
			b.WriteString(`\[`)
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString("$")
	re, err := regexp.Compile(b.String())
	if err != nil {
		return regexp.MustCompile(`^` + regexp.QuoteMeta(glob) + `$`)
	}
	return re
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// graph follows a file's imports through the checkout, each file's edges
// computed once.
type graph struct {
	root string
	pkgs map[string]pkg
	seen map[string][]string
}

type pkg struct {
	dir     string
	exports map[string]string
}

var (
	importRe = regexp.MustCompile(`(?m)(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"\n]+)['"]`)
	htmlRe   = regexp.MustCompile(`[A-Za-z0-9_.-]+\.html\b`)
	tagRe    = regexp.MustCompile(`(?:src|href)\s*=\s*["']([^"']+)["']`)
	exts     = []string{"", ".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.mjs", "/index.js"}
)

func (g *graph) closure(start string) []string {
	done := map[string]bool{start: true}
	queue := []string{start}
	for len(queue) > 0 {
		f := queue[0]
		queue = queue[1:]
		for _, n := range g.edges(f) {
			if !done[n] {
				done[n] = true
				queue = append(queue, n)
			}
		}
	}
	return sortedKeys(done)
}

func (g *graph) edges(f string) []string {
	if e, ok := g.seen[f]; ok {
		return e
	}
	g.seen[f] = nil
	b, err := os.ReadFile(filepath.Join(g.root, f))
	if err != nil {
		return nil
	}
	text := string(b)
	dir := path.Dir(f)
	var out []string
	if strings.HasSuffix(f, ".html") {
		for _, m := range tagRe.FindAllStringSubmatch(text, -1) {
			if n := g.file(path.Join(dir, m[1])); n != "" {
				out = append(out, n)
			}
		}
		g.seen[f] = out
		return out
	}
	for _, m := range importRe.FindAllStringSubmatch(text, -1) {
		if n := g.resolve(dir, m[1]); n != "" {
			out = append(out, n)
		}
	}
	for _, name := range htmlRe.FindAllString(text, -1) {
		if n := g.file(path.Join(dir, name)); n != "" {
			out = append(out, n)
		}
	}
	g.seen[f] = out
	return out
}

func (g *graph) resolve(dir, spec string) string {
	switch {
	case strings.HasPrefix(spec, "./") || strings.HasPrefix(spec, "../"):
		return g.withExt(path.Join(dir, spec))
	case strings.HasPrefix(spec, "@polyforge/"):
		name, sub := spec, "."
		if parts := strings.SplitN(spec, "/", 3); len(parts) == 3 {
			name, sub = parts[0]+"/"+parts[1], "./"+parts[2]
		}
		p, ok := g.pkgs[name]
		if !ok {
			return ""
		}
		if t, ok := p.exports[sub]; ok {
			return g.withExt(path.Join(p.dir, t))
		}
		for k, t := range p.exports {
			if pre, suf, ok := strings.Cut(k, "*"); ok && strings.HasPrefix(sub, pre) && strings.HasSuffix(sub, suf) && len(sub) >= len(pre)+len(suf) {
				return g.withExt(path.Join(p.dir, strings.ReplaceAll(t, "*", sub[len(pre):len(sub)-len(suf)])))
			}
		}
		if sub != "." {
			return g.withExt(path.Join(p.dir, sub))
		}
		return g.withExt(path.Join(p.dir, "src/index"))
	}
	return ""
}

func (g *graph) withExt(p string) string {
	for _, e := range exts {
		if n := g.file(p + e); n != "" {
			return n
		}
	}
	// A TypeScript import may name the emitted .js for its .ts source.
	if strings.HasSuffix(p, ".js") {
		return g.file(strings.TrimSuffix(p, ".js") + ".ts")
	}
	return ""
}

func (g *graph) file(p string) string {
	p = path.Clean(p)
	if p == "." || strings.HasPrefix(p, "../") {
		return ""
	}
	if st, err := os.Stat(filepath.Join(g.root, filepath.FromSlash(p))); err == nil && !st.IsDir() {
		return p
	}
	return ""
}

// workspacePackages maps each @polyforge/* workspace package to its
// directory and its source-condition exports.
func workspacePackages(root string) map[string]pkg {
	out := map[string]pkg{}
	var manifest struct {
		Workspaces []string `json:"workspaces"`
	}
	if b, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil {
		_ = json.Unmarshal(b, &manifest)
	}
	for _, w := range manifest.Workspaces {
		dirs, _ := filepath.Glob(filepath.Join(root, filepath.FromSlash(w)))
		for _, d := range dirs {
			b, err := os.ReadFile(filepath.Join(d, "package.json"))
			if err != nil {
				continue
			}
			var m struct {
				Name    string          `json:"name"`
				Exports json.RawMessage `json:"exports"`
			}
			if json.Unmarshal(b, &m) != nil || !strings.HasPrefix(m.Name, "@polyforge/") {
				continue
			}
			rel, _ := filepath.Rel(root, d)
			out[m.Name] = pkg{dir: filepath.ToSlash(rel), exports: exportTargets(m.Exports)}
		}
	}
	return out
}

// exportTargets reads an exports field: a string, or subpath keys whose
// value is a string or a conditions object, the "source" condition first.
func exportTargets(raw json.RawMessage) map[string]string {
	out := map[string]string{}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		out["."] = s
		return out
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return out
	}
	for k, v := range m {
		if json.Unmarshal(v, &s) == nil {
			out[k] = s
			continue
		}
		var cond map[string]string
		if json.Unmarshal(v, &cond) != nil {
			continue
		}
		for _, c := range []string{"source", "import", "default"} {
			if t, ok := cond[c]; ok {
				out[k] = t
				break
			}
		}
	}
	return out
}

func gitOut(dir string, args ...string) (string, error) {
	var out, errb bytes.Buffer
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return out.String(), nil
}
