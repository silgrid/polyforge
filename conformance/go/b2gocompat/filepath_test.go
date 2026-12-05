package b2gocompat

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The path/filepath sections (packages/pf-core/src/config/go/filepath.ts),
// Unix semantics: Clean, Join, IsAbs, Rel (ok = err == nil), SplitList,
// Ext, Base, Dir, and Abs under a known working directory.

func init() {
	register("filepath_clean", func(*testing.T) any { return unaryPath(filepath.Clean) })
	register("filepath_ext", func(*testing.T) any { return unaryPath(filepath.Ext) })
	register("filepath_base", func(*testing.T) any { return unaryPath(filepath.Base) })
	register("filepath_dir", func(*testing.T) any { return unaryPath(filepath.Dir) })
	register("filepath_is_abs", func(*testing.T) any { return isAbsVectors() })
	register("filepath_split_list", func(*testing.T) any { return splitListVectors() })
	register("filepath_join", func(*testing.T) any { return joinVectors() })
	register("filepath_rel", func(*testing.T) any { return relVectors() })
	register("filepath_abs", func(t *testing.T) any { return absVectors(t) })
}

type pathVec struct {
	In  gostr `json:"in"`
	Out gostr `json:"out"`
}

type pathBoolVec struct {
	In  gostr `json:"in"`
	Out bool  `json:"out"`
}

type pathListVec struct {
	In  gostr   `json:"in"`
	Out []gostr `json:"out"`
}

type joinVec struct {
	Elems []gostr `json:"elems"`
	Out   gostr   `json:"out"`
}

type relVec struct {
	Base gostr `json:"base"`
	Targ gostr `json:"targ"`
	OK   bool  `json:"ok"`
	Out  gostr `json:"out"`
}

type absVec struct {
	In  gostr `json:"in"`
	Cwd gostr `json:"cwd"`
	Out gostr `json:"out"`
}

var pathInputs = []string{
	"", ".", "..", "...", "/", "//", "///", "/.", "/..", "/../..", "./", "../", "./.", "./..", "../..", "a", "a/", "a//", "/a",
	"//a", "a/b", "a/b/", "a//b", "a/./b", "a/../b", "a/b/..", "a/b/../..", "a/b/../../..", "/a/b/../../..", "../a", "../../a",
	"a/../../b", "/../a", "abc/def/ghi", ".a", "a.", "a.b", "a.b.c", "a/.b", "a/b.", ".a.b", "a/b.c/d", "a.b/c", "a.b/", "a/.",
	"a/..", "..a", "a..", "a/..b", "a/b..", "...a", ".../a", "a/...", "/a/./b/../c/", "x/./y/./../z", "\\a\\b", "C:\\x",
	"a\x00b", "é/ü.ä", "a/\xff.\xfe", "~/x", "~", "a:b", "a:b:c", "/tmp/x.tar.gz", "x.", "/.hidden", "/a/b/.c", "a b/c d.e",
	"/a/b/c/", "/a//b//c//", "./a/./b/./", "a/b/c/../../../..", "a/b/c/../../../../d",
}

func pathInputsAll() []string {
	in := append([]string{}, pathInputs...)
	r := newRand(7)
	for range 400 {
		in = append(in, randString(r, "/./ab", 1+r.IntN(10)))
	}
	for range 100 {
		in = append(in, randString(r, "/.a:", r.IntN(8)))
	}
	return dedup(in)
}

func unaryPath(f func(string) string) []pathVec {
	var out []pathVec
	for _, s := range pathInputsAll() {
		out = append(out, pathVec{In: gostr(s), Out: gostr(f(s))})
	}
	return out
}

func isAbsVectors() []pathBoolVec {
	var out []pathBoolVec
	for _, s := range pathInputsAll() {
		out = append(out, pathBoolVec{In: gostr(s), Out: filepath.IsAbs(s)})
	}
	return out
}

func splitListVectors() []pathListVec {
	in := []string{"", ":", "::", "a", "a:", ":a", "a:b", "a::b", "/usr/bin:/bin", "/a b:/c", "a:b:c:", "é:\xff"}
	r := newRand(8)
	for range 100 {
		in = append(in, randString(r, ":/ab", r.IntN(8)))
	}
	var out []pathListVec
	for _, s := range dedup(in) {
		out = append(out, pathListVec{In: gostr(s), Out: gostrs(filepath.SplitList(s))})
	}
	return out
}

func joinVectors() []joinVec {
	cases := [][]string{
		{}, {""}, {"", ""}, {"a"}, {"a", ""}, {"", "a"}, {"a", "b"}, {"a/", "b"}, {"a", "/b"}, {"/", "a"}, {"/", ""}, {"", "/"},
		{"a", "..", "b"}, {"a", "../..", "b"}, {"/a", "../..", "b"}, {"", "", "a"}, {"a", "", "b"}, {".", "a"}, {"..", "a"},
		{"a", "."}, {"a", ".."}, {"/", "/"}, {"//", "//a"}, {"a\x00", "b"}, {"é", "\xff"},
	}
	r := newRand(9)
	for range 300 {
		n := r.IntN(5)
		c := make([]string, n)
		for i := range c {
			c[i] = randString(r, "/./ab", r.IntN(6))
		}
		cases = append(cases, c)
	}
	var out []joinVec
	for _, c := range cases {
		out = append(out, joinVec{Elems: gostrs(c), Out: gostr(filepath.Join(c...))})
	}
	return out
}

func relVectors() []relVec {
	pairs := [][2]string{
		{"a/b", "a/b"}, {"a/b", "a/b/c"}, {"a/b/c", "a/b"}, {"a/b", "a/c"}, {"/a", "/b"}, {"/a", "b"}, {"a", "/b"},
		{".", "a"}, {"a", "."}, {"", "a"}, {"a", ""}, {"", ""}, {"..", "a"}, {"a", ".."}, {"../a", "b"}, {"a", "../b"},
		{"../a", "../b"}, {"/", "/a/b"}, {"/a/b", "/"}, {"/a/b/c", "/a/x/y"}, {"a/b/../c", "a/c/d"}, {"/../a", "/a"},
		{"..", ".."}, {"../..", ".."}, {"..", "../.."}, {"a/..", "b"}, {"/a/b", "/a/bc"}, {"/ab", "/a/b"}, {"a/b/", "a/b/c/"},
		{"/a/./b", "/a/b/./c"}, {"é", "é/\xff"},
	}
	r := newRand(10)
	for range 400 {
		pairs = append(pairs, [2]string{randString(r, "/./ab", r.IntN(8)), randString(r, "/./ab", r.IntN(8))})
	}
	var out []relVec
	for _, p := range pairs {
		s, err := filepath.Rel(p[0], p[1])
		v := relVec{Base: gostr(p[0]), Targ: gostr(p[1]), OK: err == nil}
		if err == nil {
			v.Out = gostr(s)
		}
		out = append(out, v)
	}
	return out
}

// absVectors runs filepath.Abs with the working directory at "/" and at a
// three-level directory under a temp dir (written as /CWD/w/x/y; the inputs
// climb at most two levels so the answer stays under the temp dir).
func absVectors(t *testing.T) []absVec {
	in := []string{"", ".", "..", "a", "a/b", "./a", "../a", "../../a", "a/..", "a/../..", "/", "/a/../b", "//a", "a//b/", "/..",
		"é", "\xff", "a/./b/../../c"}
	r := newRand(11)
	for range 100 {
		s := randString(r, "/.ab", r.IntN(8))
		if strings.Count(s, "..") <= 2 {
			in = append(in, s)
		}
	}
	in = dedup(in)
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := os.Chdir(old); err != nil {
			t.Fatal(err)
		}
	}()
	tmp, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	deep := filepath.Join(tmp, "w", "x", "y")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	var out []absVec
	for _, cwd := range []string{"/", deep} {
		if err := os.Chdir(cwd); err != nil {
			t.Fatal(err)
		}
		for _, s := range in {
			a, err := filepath.Abs(s)
			if err != nil {
				t.Fatal(err)
			}
			shown, ok := strings.CutPrefix(a, tmp)
			if cwd == "/" {
				shown, ok = a, true
			} else if filepath.IsAbs(s) {
				shown, ok = a, true
			} else {
				shown = "/CWD" + shown
			}
			if !ok {
				t.Fatalf("Abs(%q) in %s left the temp dir: %s", s, cwd, a)
			}
			show := cwd
			if cwd != "/" {
				show = "/CWD/w/x/y"
			}
			out = append(out, absVec{In: gostr(s), Cwd: gostr(show), Out: gostr(shown)})
		}
	}
	return out
}
