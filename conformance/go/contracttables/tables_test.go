package contracttables

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// root is the repository root (the test runs in conformance/go/contracttables).
var root = filepath.Join("..", "..", "..")

const (
	routesFile = "conformance/tables/uds-routes.json"
	envFile    = "conformance/tables/pf-env.json"
	regen      = "PF_WRITE_CONTRACT_TABLES=1 go test ./conformance/go/contracttables (from the repository root), then node packages/pf-core/scripts/gen-contract.ts"
)

// route is one registered pattern of the daemon's UDS mux.
type route struct {
	Layer   string `json:"layer"`   // "host" (the machine mux) or "cell" (a Cell's own table)
	Method  string `json:"method"`  // "" = every method
	Path    string `json:"path"`    // the ServeMux path pattern
	Pattern string `json:"pattern"` // the registered pattern, as resolved
	Handler string `json:"handler"`
	Func    string `json:"func"`
	Site    string `json:"site"`
	line    int
}

type routesDoc struct {
	Comment string  `json:"comment"`
	Source  string  `json:"source"`
	Routes  []route `json:"routes"`
}

// envSite is one place the Go tree names a PF_* variable.
type envSite struct {
	Site string `json:"site"`
	// Role: "read" (os.Getenv/LookupEnv argument), "write"
	// (os.Setenv/Unsetenv), "child-env" (a "NAME=" literal, a spawned
	// process's environment), "const:<Name>"/"var:<Name>" (a declared
	// name), "ref" (any other literal use), "asset" (an embedded
	// step-agent asset that reads it).
	Role string `json:"role"`
}

type envVar struct {
	Name   string    `json:"name"`
	Prefix bool      `json:"prefix,omitempty"` // a name prefix (PF_PARAM_<NAME>)
	Sites  []envSite `json:"sites"`
}

type envDoc struct {
	Comment string   `json:"comment"`
	Scope   string   `json:"scope"`
	Vars    []envVar `json:"vars"`
}

// encode is the tables' one JSON spelling (schemagen's: indented, HTML
// left alone, trailing newline).
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// goFiles answers the non-test Go files under dir (testdata skipped),
// sorted.
func goFiles(dir string, recursive bool) ([]string, error) {
	var out []string
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if p != dir && (!recursive || d.Name() == "testdata") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(p, ".go") && !strings.HasSuffix(p, "_test.go") {
			out = append(out, p)
		}
		return nil
	})
	sort.Strings(out)
	return out, err
}

func rel(p string) string {
	r, _ := filepath.Rel(root, p)
	return filepath.ToSlash(r)
}

// stringConsts answers the package-level string constants of files.
func stringConsts(files []*ast.File) map[string]string {
	consts := map[string]string{}
	var exprs = map[string]ast.Expr{}
	for _, f := range files {
		for _, decl := range f.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.CONST {
				continue
			}
			for _, spec := range gd.Specs {
				vs := spec.(*ast.ValueSpec)
				for i, n := range vs.Names {
					if i < len(vs.Values) {
						exprs[n.Name] = vs.Values[i]
					}
				}
			}
		}
	}
	for changed := true; changed; {
		changed = false
		for name, e := range exprs {
			if _, done := consts[name]; done {
				continue
			}
			if s, ok := resolveString(e, consts); ok {
				consts[name] = s
				changed = true
			}
		}
	}
	return consts
}

// resolveString answers the value of a string expression made of literals,
// known constants and +.
func resolveString(e ast.Expr, consts map[string]string) (string, bool) {
	switch e := e.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		s, err := strconv.Unquote(e.Value)
		return s, err == nil
	case *ast.Ident:
		s, ok := consts[e.Name]
		return s, ok
	case *ast.ParenExpr:
		return resolveString(e.X, consts)
	case *ast.BinaryExpr:
		if e.Op != token.ADD {
			return "", false
		}
		a, ok1 := resolveString(e.X, consts)
		b, ok2 := resolveString(e.Y, consts)
		return a + b, ok1 && ok2
	}
	return "", false
}

func recvName(fd *ast.FuncDecl) string {
	if fd.Recv == nil || len(fd.Recv.List) == 0 {
		return ""
	}
	t := fd.Recv.List[0].Type
	if st, ok := t.(*ast.StarExpr); ok {
		t = st.X
	}
	if id, ok := t.(*ast.Ident); ok {
		return id.Name
	}
	return ""
}

// extractRoutes answers every mux registration of the daemon package.
func extractRoutes() ([]route, error) {
	dir := filepath.Join(root, "internal", "polyforge", "daemon")
	paths, err := goFiles(dir, false)
	if err != nil {
		return nil, err
	}
	fset := token.NewFileSet()
	var files []*ast.File
	for _, p := range paths {
		f, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			return nil, err
		}
		files = append(files, f)
	}
	consts := stringConsts(files)
	var out []route
	var bad []string
	for i, f := range files {
		for _, decl := range f.Decls {
			fd, ok := decl.(*ast.FuncDecl)
			if !ok || fd.Body == nil {
				continue
			}
			recv := recvName(fd)
			fn := fd.Name.Name
			if recv != "" {
				fn = "(*" + recv + ")." + fn
			}
			ast.Inspect(fd.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || len(call.Args) != 2 {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || (sel.Sel.Name != "HandleFunc" && sel.Sel.Name != "Handle") {
					return true
				}
				line := fset.Position(call.Pos()).Line
				site := fmt.Sprintf("%s:%d", rel(paths[i]), line)
				pat, ok := resolveString(call.Args[0], consts)
				if !ok {
					bad = append(bad, site)
					return true
				}
				var h bytes.Buffer
				_ = printer.Fprint(&h, fset, call.Args[1])
				r := route{Pattern: pat, Handler: h.String(), Func: fn, Site: site, line: line}
				switch recv {
				case "Daemon":
					r.Layer = "cell"
				case "Host":
					r.Layer = "host"
				default:
					r.Layer = strings.ToLower(recv)
				}
				r.Path = pat
				if m, p, ok := strings.Cut(pat, " "); ok {
					r.Method, r.Path = m, strings.TrimSpace(p)
				}
				out = append(out, r)
				return true
			})
		}
	}
	if len(bad) > 0 {
		return nil, fmt.Errorf("route patterns not resolvable to a string (extend resolveString): %s", strings.Join(bad, ", "))
	}
	sort.SliceStable(out, func(a, b int) bool {
		if out[a].Layer != out[b].Layer {
			return out[a].Layer > out[b].Layer // host before cell
		}
		fa, _, _ := strings.Cut(out[a].Site, ":")
		fb, _, _ := strings.Cut(out[b].Site, ":")
		if fa != fb {
			return fa < fb
		}
		return out[a].line < out[b].line
	})
	return out, nil
}

var (
	envLiteral = regexp.MustCompile(`^PF_[A-Z0-9_]+=?$`)
	envToken   = regexp.MustCompile(`\bPF_[A-Z][A-Z0-9_]*`)
)

// extractEnv answers every PF_* name of internal/ and cmd/ (see envSite).
func extractEnv() ([]envVar, error) {
	byName := map[string]*envVar{}
	add := func(name, site, role string) {
		v := byName[name]
		if v == nil {
			v = &envVar{Name: name, Prefix: strings.HasSuffix(name, "_")}
			byName[name] = v
		}
		v.Sites = append(v.Sites, envSite{Site: site, Role: role})
	}
	fset := token.NewFileSet()
	for _, top := range []string{"cmd", "internal"} {
		paths, err := goFiles(filepath.Join(root, top), true)
		if err != nil {
			return nil, err
		}
		for _, p := range paths {
			f, err := parser.ParseFile(fset, p, nil, 0)
			if err != nil {
				return nil, err
			}
			var stack []ast.Node
			ast.Inspect(f, func(n ast.Node) bool {
				if n == nil {
					stack = stack[:len(stack)-1]
					return true
				}
				defer func() { stack = append(stack, n) }()
				lit, ok := n.(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					return true
				}
				s, err := strconv.Unquote(lit.Value)
				if err != nil || !envLiteral.MatchString(s) {
					return true
				}
				site := fmt.Sprintf("%s:%d", rel(p), fset.Position(lit.Pos()).Line)
				add(strings.TrimSuffix(s, "="), site, envRole(s, lit, stack))
				return true
			})
		}
	}
	// the embedded step-agent assets (pi extensions the engine writes into
	// a step's agent directory): every PF_* token of a non-test source
	assetDir := filepath.Join(root, "internal")
	err := filepath.WalkDir(assetDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "testdata" || d.Name() == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		base := d.Name()
		if strings.HasSuffix(base, ".go") || strings.HasSuffix(base, ".md") || strings.Contains(base, ".test.") {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil || bytes.IndexByte(raw, 0) >= 0 {
			return err
		}
		for i, line := range strings.Split(string(raw), "\n") {
			seen := map[string]bool{}
			for _, m := range envToken.FindAllString(line, -1) {
				if !seen[m] {
					seen[m] = true
					add(m, fmt.Sprintf("%s:%d", rel(p), i+1), "asset")
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	var out []envVar
	for _, v := range byName {
		out = append(out, *v)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out, nil
}

// envRole classifies a PF_* literal by where it stands (stack: its
// ancestors, innermost last).
func envRole(s string, lit *ast.BasicLit, stack []ast.Node) string {
	if strings.HasSuffix(s, "=") {
		return "child-env"
	}
	if len(stack) == 0 {
		return "ref"
	}
	switch p := stack[len(stack)-1].(type) {
	case *ast.CallExpr:
		if sel, ok := p.Fun.(*ast.SelectorExpr); ok {
			if x, ok := sel.X.(*ast.Ident); ok && x.Name == "os" && len(p.Args) > 0 && p.Args[0] == lit {
				switch sel.Sel.Name {
				case "Getenv", "LookupEnv":
					return "read"
				case "Setenv", "Unsetenv":
					return "write"
				}
			}
		}
	case *ast.ValueSpec:
		kind := "var"
		if len(stack) >= 2 {
			if gd, ok := stack[len(stack)-2].(*ast.GenDecl); ok && gd.Tok == token.CONST {
				kind = "const"
			}
		}
		for i, v := range p.Values {
			if v == lit && i < len(p.Names) {
				return kind + ":" + p.Names[i].Name
			}
		}
	}
	return "ref"
}

func tables() (routes, env []byte, err error) {
	rs, err := extractRoutes()
	if err != nil {
		return nil, nil, err
	}
	routes, err = encode(routesDoc{
		Comment: "The Go daemon's UDS route table (polyforge#286 dev.29 A0): every mux registration of internal/polyforge/daemon. host = the machine mux (Host.handler, lifecycleRoutes), whose catch-all \"/\" forwards to the routed Cell's own table (cell = Daemon.routes). Written by " + regen + ".",
		Source:  "internal/polyforge/daemon/*.go (non-test), mux.HandleFunc/Handle",
		Routes:  rs,
	})
	if err != nil {
		return nil, nil, err
	}
	vs, err := extractEnv()
	if err != nil {
		return nil, nil, err
	}
	env, err = encode(envDoc{
		Comment: "The PF_* environment variables the Go tree names (polyforge#286 dev.29 A0). Written by " + regen + ".",
		Scope:   "non-test Go files under cmd/ and internal/ (testdata skipped): a string literal that is exactly PF_NAME or PF_NAME= (a child's environment entry); plus every PF_* token of the non-test, non-markdown, non-Go files under internal/ (the embedded step-agent assets), role asset",
		Vars:    vs,
	})
	return routes, env, err
}

// TestContractTablesAreCurrent: the committed route and env tables are
// exactly what this tree registers and names — a route or a PF_* name
// added, removed or moved without regenerating is red here.
func TestContractTablesAreCurrent(t *testing.T) {
	routes, env, err := tables()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][]byte{routesFile: routes, envFile: env}
	if os.Getenv("PF_WRITE_CONTRACT_TABLES") == "1" {
		for f, body := range want {
			p := filepath.Join(root, filepath.FromSlash(f))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, body, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, f := range []string{routesFile, envFile} {
		got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(f)))
		if err != nil {
			t.Fatalf("%v (write it: %s)", err, regen)
		}
		if !bytes.Equal(got, want[f]) {
			t.Errorf("%s is stale — a daemon route or a PF_* name changed: run %s", f, regen)
		}
	}
}

// TestContractTablesSeeTheKnownFaces: the extractors still find the faces
// the contract is about (an extractor that silently finds nothing would
// pin an empty table).
func TestContractTablesSeeTheKnownFaces(t *testing.T) {
	rs, err := extractRoutes()
	if err != nil {
		t.Fatal(err)
	}
	have := map[string]bool{}
	for _, r := range rs {
		have[r.Layer+" "+r.Pattern] = true
	}
	for _, want := range []string{"cell POST /step/call", "cell GET /jobs/{wi}/watch", "host GET /status", "host /aihub/{path...}", "host /", "cell GET /task/memories/{id}"} {
		if !have[want] {
			t.Errorf("route %q not found among %d", want, len(rs))
		}
	}
	vs, err := extractEnv()
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, v := range vs {
		names[v.Name] = true
	}
	// the step environment (docs/reference/workflow-contract.md, "The
	// step interface") and the CLI's own reads
	for _, want := range []string{"PF_WI_ID", "PF_DAEMON_ID", "PF_DAEMON_SOCKET", "PF_ROUND", "PF_STEP", "PF_SPAWN",
		"PF_TOOL_WINDOW_MS", "PF_CAPSULE", "PF_LANE_DIR", "PF_SHARED_DIR", "PF_PYTHON", "PF_CELL", "PF_CELL_SERVER",
		"PF_DEPLOY_ENV", "PF_CELL_TARGETS", "PF_CONTAINER_ENGINE", "PF_PROFILE", "PF_USER_ID", "PF_CRASH_AT", "PF_PARAM_"} {
		if !names[want] {
			t.Errorf("PF_* name %s not found", want)
		}
	}
}
