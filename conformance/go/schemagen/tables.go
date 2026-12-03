package main

// tables.go: the tables read from the Go sources (not by reflection): the
// error code registry, the crash points, and the registry of wire types
// registry_gen.go lists.

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// codeShape is a typed error code: an upper-case family and an HTTP-like
// three-digit status.
var codeShape = regexp.MustCompile(`^[A-Z]+-\d{3}$`)

// errorCode is one row of error-codes.json.
type errorCode struct {
	Code   string `json:"code"`
	Name   string `json:"name"`
	Family string `json:"family"`
	Status int    `json:"http_status"`
	Doc    string `json:"doc,omitempty"`
}

// errorCodes reads every `Err* = "<FAMILY>-<NNN>"` constant of errors.go,
// with the comment that documents it (its own line comment, else the
// comment block above it).
func errorCodes(path string) (map[string]any, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
	if err != nil {
		return nil, err
	}
	var rows []errorCode
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok || gd.Tok != token.CONST {
			continue
		}
		for _, sp := range gd.Specs {
			vs := sp.(*ast.ValueSpec)
			for i, n := range vs.Names {
				if i >= len(vs.Values) {
					continue
				}
				lit, ok := vs.Values[i].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					continue
				}
				code, _ := strconv.Unquote(lit.Value)
				if !codeShape.MatchString(code) {
					continue
				}
				doc := ""
				if vs.Comment != nil {
					doc = strings.TrimSpace(vs.Comment.Text())
				} else if vs.Doc != nil {
					doc = strings.TrimSpace(vs.Doc.Text())
				}
				st, _ := strconv.Atoi(code[len(code)-3:])
				rows = append(rows, errorCode{Code: code, Name: n.Name, Family: code[:len(code)-4], Status: st,
					Doc: strings.Join(strings.Fields(doc), " ")})
			}
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Code != rows[j].Code {
			return rows[i].Code < rows[j].Code
		}
		return rows[i].Name < rows[j].Name
	})
	return map[string]any{
		"source":   "internal/common/api/errors.go",
		"envelope": "a refusal is {\"code\",\"detail\",\"extra\"} (api.Error); the CLI's stderr carries it as its last line under --json, and the HTTP status is the code's numeric suffix",
		"codes":    rows,
	}, nil
}

// crashPoint is one row of crashpoints.json.
type crashPoint struct {
	Point   string `json:"point"`
	Family  string `json:"family"`
	Package string `json:"package"`
	File    string `json:"file"`
	// line is the call's line: the sort key only (a line in the export
	// would make every edit above a crash point a stale export)
	line int
}

// crashPoints finds every crashpoint.At(<name>) call of the non-test Go
// files under dir: a constant name is resolved in its package, a computed
// suffix ("driver.collected:" + stepID) is written <stepID>.
func crashPoints(dir string) (map[string]any, error) {
	byPkg := map[string][]*ast.File{}
	fsets := map[string]*token.FileSet{}
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		pd := filepath.Dir(p)
		fset := fsets[pd]
		if fset == nil {
			fset = token.NewFileSet()
			fsets[pd] = fset
		}
		f, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			return err
		}
		byPkg[pd] = append(byPkg[pd], f)
		return nil
	})
	if err != nil {
		return nil, err
	}
	var rows []crashPoint
	for pd, files := range byPkg {
		consts := map[string]string{}
		for _, f := range files {
			for _, d := range f.Decls {
				gd, ok := d.(*ast.GenDecl)
				if !ok || gd.Tok != token.CONST {
					continue
				}
				for _, sp := range gd.Specs {
					vs := sp.(*ast.ValueSpec)
					for i, n := range vs.Names {
						if i < len(vs.Values) {
							if lit, ok := vs.Values[i].(*ast.BasicLit); ok && lit.Kind == token.STRING {
								consts[n.Name], _ = strconv.Unquote(lit.Value)
							}
						}
					}
				}
			}
		}
		for _, f := range files {
			ast.Inspect(f, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || len(call.Args) != 1 {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "At" {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); !ok || id.Name != "crashpoint" {
					return true
				}
				name := pointName(call.Args[0], consts)
				pos := fsets[pd].Position(call.Pos())
				rel, _ := filepath.Rel(filepath.Dir(dir), pos.Filename)
				fam := name
				if i := strings.IndexAny(fam, ":<"); i >= 0 {
					fam = strings.TrimRight(fam[:i], "-:")
				}
				rows = append(rows, crashPoint{Point: name, Family: fam, Package: filepath.ToSlash(filepath.Dir(rel)),
					File: filepath.ToSlash(rel), line: pos.Line})
				return true
			})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].File != rows[j].File {
			return rows[i].File < rows[j].File
		}
		return rows[i].line < rows[j].line
	})
	return map[string]any{
		"switch": "PF_CRASH_AT=<point>: the process SIGKILLs itself on reaching the point (internal/polyforge/crashpoint); a computed suffix is written <name>",
		"points": rows,
	}, nil
}

// pointName renders a crash point argument.
func pointName(e ast.Expr, consts map[string]string) string {
	switch x := e.(type) {
	case *ast.BasicLit:
		s, _ := strconv.Unquote(x.Value)
		return s
	case *ast.Ident:
		if v, ok := consts[x.Name]; ok {
			return v
		}
		return "<" + x.Name + ">"
	case *ast.BinaryExpr:
		return pointName(x.X, consts) + pointName(x.Y, consts)
	case *ast.SelectorExpr:
		return "<" + x.Sel.Name + ">"
	case *ast.CallExpr:
		if len(x.Args) == 1 {
			return "<" + exprName(x.Args[0]) + ">"
		}
		return "<call>"
	}
	return "<expr>"
}

func exprName(e ast.Expr) string {
	switch x := e.(type) {
	case *ast.Ident:
		return x.Name
	case *ast.SelectorExpr:
		return exprName(x.X) + "." + x.Sel.Name
	}
	return "expr"
}

// cliTypes are the cli group's documents: what the pf CLI's --json faces
// print that is neither a protocol nor an api type (the engine status and
// the answers of the engine routes the CLI relays as they are).
var cliTypes = []string{
	"cli.StatusResponse", "cli.SubmitResponse", "cli.AdoptResponse", "cli.DrainResponse",
	"cli.ConfigReloadResponse", "cli.ConfigCheckResponse", "cli.KeyVerifyResponse",
	"cli.ResumePausedResponse", "cli.ProfilesResponse", "cli.UnclassifiedReport", "cli.WIView",
	"modelhealth.Profile", "task.Task",
}

// exportedStructs lists a package dir's exported, non-generic struct
// type names (non-test files).
func exportedStructs(dir string) ([]string, error) {
	fset := token.NewFileSet()
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range ents {
		n := e.Name()
		if !strings.HasSuffix(n, ".go") || strings.HasSuffix(n, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, filepath.Join(dir, n), nil, 0)
		if err != nil {
			return nil, err
		}
		for _, d := range f.Decls {
			gd, ok := d.(*ast.GenDecl)
			if !ok || gd.Tok != token.TYPE {
				continue
			}
			for _, sp := range gd.Specs {
				ts := sp.(*ast.TypeSpec)
				if _, ok := ts.Type.(*ast.StructType); !ok || !ts.Name.IsExported() || ts.TypeParams != nil {
					continue
				}
				names = append(names, ts.Name.Name)
			}
		}
	}
	sort.Strings(names)
	return names, nil
}

// writeRegistry rewrites registry_gen.go: every exported struct type of
// the protocol and api packages, and cliTypes.
func writeRegistry(root string) error {
	var b bytes.Buffer
	b.WriteString("// Code generated by `go run ./conformance/go/schemagen -registry`; DO NOT EDIT.\n\npackage main\n\n")
	b.WriteString("import (\n\t\"reflect\"\n\n")
	b.WriteString("\t\"github.com/silgrid/polyforge/internal/common/api\"\n")
	b.WriteString("\t\"github.com/silgrid/polyforge/internal/common/protocol\"\n")
	b.WriteString("\t\"github.com/silgrid/polyforge/internal/polyforge/cli\"\n")
	b.WriteString("\t\"github.com/silgrid/polyforge/internal/polyforge/modelhealth\"\n")
	b.WriteString("\t\"github.com/silgrid/polyforge/internal/polyforge/task\"\n)\n\n")
	b.WriteString("// registry lists the root types of each schema group.\nvar registry = map[string][]reflect.Type{\n")
	for _, g := range []struct{ group, pkg, dir string }{
		{"api", "api", filepath.Join(root, "internal", "common", "api")},
		{"protocol", "protocol", filepath.Join(root, "internal", "common", "protocol")},
	} {
		names, err := exportedStructs(g.dir)
		if err != nil {
			return err
		}
		fmt.Fprintf(&b, "\t%q: {\n", g.group)
		for _, n := range names {
			fmt.Fprintf(&b, "\t\treflect.TypeOf(%s.%s{}),\n", g.pkg, n)
		}
		b.WriteString("\t},\n")
	}
	b.WriteString("\t\"cli\": {\n")
	for _, n := range cliTypes {
		fmt.Fprintf(&b, "\t\treflect.TypeOf(%s{}),\n", n)
	}
	b.WriteString("\t},\n}\n")
	src, err := format.Source(b.Bytes())
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(root, "conformance", "go", "schemagen", "registry_gen.go"), src, 0o644)
}
