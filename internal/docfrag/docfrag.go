// Package docfrag keeps a file that many changes append to as a head plus
// one fragment per work item: the file in the tree is the head, each
// change writes its sections into a fragment file of its own (so parallel
// changes never touch the same bytes), and a release assembles them —
// the head followed by every fragment, byte for byte, in name order.
//
// What is fragmented is the repository's declaration, .polyforge/fragments.conf:
//
//	doc=<file> <fragment directory>   one line per fragmented file
//	section=<regexp>                  a section's heading line
//	key=<regexp with one group>       the work item a heading names (adopt)
//
// A fragment is <dir>/<name>.md: optional blank lines, a heading line the
// section regexp matches, anything after it, a final newline. The order is
// natural by the name's leading number, then by the whole name; it needs no
// git, so a release snapshot without history assembles the same bytes.
package docfrag

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// ConfPath is the declaration, relative to the repository root.
const ConfPath = ".polyforge/fragments.conf"

// Doc is one fragmented file and its fragment directory, both relative to
// the repository root, slash-separated.
type Doc struct {
	Path string
	Dir  string
}

// Conf is the repository's declaration; a missing file declares nothing.
type Conf struct {
	Docs    []Doc
	Section *regexp.Regexp
	Key     *regexp.Regexp
}

// LoadConf reads root's declaration.
func LoadConf(root string) (Conf, error) {
	var c Conf
	raw, err := os.ReadFile(filepath.Join(root, ConfPath))
	if os.IsNotExist(err) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	for n, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		at := fmt.Sprintf("%s:%d", ConfPath, n+1)
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return c, fmt.Errorf("%s: want key=value, got %q", at, line)
		}
		switch k {
		case "doc":
			f := strings.Fields(v)
			if len(f) != 2 {
				return c, fmt.Errorf("%s: doc= wants <file> <fragment directory>", at)
			}
			var d [2]string
			for i, p := range f {
				cp, err := relPath(p)
				if err != nil {
					return c, fmt.Errorf("%s: %v", at, err)
				}
				d[i] = cp
			}
			c.Docs = append(c.Docs, Doc{Path: d[0], Dir: d[1]})
		case "section", "key":
			re, err := regexp.Compile(v)
			if err != nil {
				return c, fmt.Errorf("%s: %v", at, err)
			}
			if k == "section" {
				if c.Section != nil {
					return c, fmt.Errorf("%s: section= declared twice", at)
				}
				c.Section = re
			} else {
				if c.Key != nil {
					return c, fmt.Errorf("%s: key= declared twice", at)
				}
				if re.NumSubexp() < 1 {
					return c, fmt.Errorf("%s: key= needs a group, the work item's id", at)
				}
				c.Key = re
			}
		default:
			return c, fmt.Errorf("%s: unknown key %q", at, k)
		}
	}
	if len(c.Docs) > 0 && c.Section == nil {
		return c, fmt.Errorf("%s: doc= needs section=", ConfPath)
	}
	return c, nil
}

func relPath(p string) (string, error) {
	c := path.Clean(p)
	if p == "" || path.IsAbs(p) || c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return "", fmt.Errorf("%q is not a repository-relative path", p)
	}
	return c, nil
}

// Less orders fragment names: by their leading number when both have one
// (a name with none comes after), then by the whole name.
func Less(a, b string) bool {
	na, nb := leadingDigits(a), leadingDigits(b)
	switch {
	case na != "" && nb == "":
		return true
	case na == "" && nb != "":
		return false
	case na != "":
		ta, tb := strings.TrimLeft(na, "0"), strings.TrimLeft(nb, "0")
		if len(ta) != len(tb) {
			return len(ta) < len(tb)
		}
		if ta != tb {
			return ta < tb
		}
	}
	return a < b
}

func leadingDigits(s string) string {
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	return s[:i]
}

// doc answers the declaration of rel, if any.
func (c Conf) doc(rel string) (Doc, bool) {
	for _, d := range c.Docs {
		if d.Path == rel {
			return d, true
		}
	}
	return Doc{}, false
}

// Fragments lists d's fragments, repository-relative, in assembly order;
// anything else in the directory is refused rather than skipped, so a
// misnamed fragment cannot silently drop out of a release.
func Fragments(root string, c Conf, d Doc) ([]string, error) {
	ents, err := os.ReadDir(filepath.Join(root, filepath.FromSlash(d.Dir)))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range ents {
		if e.IsDir() || !e.Type().IsRegular() || !strings.HasSuffix(e.Name(), ".md") {
			return nil, fmt.Errorf("%s/%s is not a fragment (only <name>.md files belong in %s)", d.Dir, e.Name(), d.Dir)
		}
		names = append(names, e.Name())
	}
	sort.SliceStable(names, func(i, j int) bool { return Less(names[i], names[j]) })
	out := make([]string, len(names))
	for i, n := range names {
		out[i] = d.Dir + "/" + n
		b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(out[i])))
		if err != nil {
			return nil, err
		}
		if err := c.CheckFragment(b); err != nil {
			return nil, fmt.Errorf("%s: %v", out[i], err)
		}
	}
	return out, nil
}

// CheckFragment answers why b is not a fragment's shape, or nil.
func (c Conf) CheckFragment(b []byte) error {
	if len(b) == 0 || b[len(b)-1] != '\n' {
		return fmt.Errorf("a fragment is non-empty and ends with a newline")
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if !c.Section.MatchString(line) {
			return fmt.Errorf("the first non-blank line must be a section heading (%s), got %q", c.Section, line)
		}
		return nil
	}
	return fmt.Errorf("a fragment holds a section, not only blank lines")
}

// Compose answers rel as a release would assemble it: the file, then its
// fragments. A file the declaration does not name is answered as it is.
func Compose(root, rel string) ([]byte, error) {
	c, err := LoadConf(root)
	if err != nil {
		return nil, err
	}
	head, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		return nil, err
	}
	d, ok := c.doc(path.Clean(rel))
	if !ok {
		return head, nil
	}
	frags, err := Fragments(root, c, d)
	if err != nil {
		return nil, err
	}
	out := append([]byte(nil), head...)
	for _, f := range frags {
		b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(f)))
		if err != nil {
			return nil, err
		}
		out = append(out, b...)
	}
	return out, nil
}

// Assemble writes every declared file's composition in place and deletes
// the fragments it took; it answers the files it changed. Running it again
// changes nothing.
func Assemble(root string, c Conf) ([]string, error) {
	var done []string
	for _, d := range c.Docs {
		frags, err := Fragments(root, c, d)
		if err != nil {
			return done, err
		}
		if len(frags) == 0 {
			continue
		}
		out, err := Compose(root, d.Path)
		if err != nil {
			return done, err
		}
		if err := writeFile(filepath.Join(root, filepath.FromSlash(d.Path)), out); err != nil {
			return done, err
		}
		for _, f := range frags {
			if err := os.Remove(filepath.Join(root, filepath.FromSlash(f))); err != nil {
				return done, err
			}
		}
		_ = os.Remove(filepath.Join(root, filepath.FromSlash(d.Dir))) // only when empty
		done = append(done, d.Path)
	}
	return done, nil
}

// Adopt moves the sections appended to d past its released bytes into
// fragments, one per work item the key names (after that item's fragment
// when it exists), and cuts d back to the released bytes. It answers the
// fragments it wrote; on a refusal nothing is written.
func Adopt(root string, c Conf, d Doc, released []byte) ([]string, error) {
	if c.Key == nil {
		return nil, fmt.Errorf("%s declares no key=: adopt cannot name a fragment", ConfPath)
	}
	docPath := filepath.Join(root, filepath.FromSlash(d.Path))
	cur, err := os.ReadFile(docPath)
	if err != nil {
		return nil, err
	}
	if !bytes.HasPrefix(cur, released) {
		return nil, fmt.Errorf("%s no longer starts with its released bytes: a released byte was rewritten", d.Path)
	}
	sections, err := c.split(string(cur[len(released):]))
	if err != nil {
		return nil, fmt.Errorf("%s: %v", d.Path, err)
	}
	if len(sections) == 0 {
		return nil, nil
	}
	add := map[string]string{}
	for _, s := range sections {
		m := c.Key.FindStringSubmatch(s.heading)
		if m == nil || m[1] == "" {
			return nil, fmt.Errorf("%s: the heading %q names no work item (%s)", d.Path, s.heading, c.Key)
		}
		add[d.Dir+"/"+m[1]+".md"] += s.text
	}
	var names []string
	for n := range add {
		names = append(names, n)
	}
	sort.SliceStable(names, func(i, j int) bool { return Less(path.Base(names[i]), path.Base(names[j])) })
	write := map[string][]byte{}
	for _, n := range names {
		old, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(n)))
		if err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		b := append(old, add[n]...)
		if err := c.CheckFragment(b); err != nil {
			return nil, fmt.Errorf("%s: %v", n, err)
		}
		write[n] = b
	}
	if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(d.Dir)), 0o755); err != nil {
		return nil, err
	}
	for _, n := range names {
		if err := writeFile(filepath.Join(root, filepath.FromSlash(n)), write[n]); err != nil {
			return nil, err
		}
	}
	return names, writeFile(docPath, released)
}

type section struct{ heading, text string }

// split cuts text before each heading's run of preceding blank lines; text
// before the first heading may only be blank.
func (c Conf) split(text string) ([]section, error) {
	if text == "" {
		return nil, nil
	}
	lines := strings.SplitAfter(text, "\n")
	var out []section
	start := 0
	for i, line := range lines {
		if !c.Section.MatchString(strings.TrimRight(line, "\n")) {
			continue
		}
		cut := i
		for cut > start && strings.TrimSpace(lines[cut-1]) == "" {
			cut--
		}
		if len(out) == 0 {
			if cut != start {
				return nil, fmt.Errorf("text past the released bytes before the first section: %q", strings.Join(lines[start:cut], ""))
			}
			cut = start
		} else {
			out[len(out)-1].text = strings.Join(lines[start:cut], "")
		}
		out = append(out, section{heading: strings.TrimRight(line, "\n")})
		start = cut
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("text past the released bytes holds no section heading (%s)", c.Section)
	}
	out[len(out)-1].text = strings.Join(lines[start:], "")
	if !strings.HasSuffix(text, "\n") {
		return nil, fmt.Errorf("the appended text does not end with a newline")
	}
	return out, nil
}

// ReleasedHead answers why the file's head head cannot stand beside waiting
// fragments: while any wait, the head is exactly the released bytes, so a
// section appended to the file directly is caught. Once a release assembled
// them there are none and the grown head passes.
func ReleasedHead(head, released []byte, frags []string) error {
	if len(frags) == 0 || bytes.Equal(head, released) {
		return nil
	}
	return fmt.Errorf("the file has bytes past its latest release while %d fragment(s) wait: a section was appended to it directly; run `go run ./tools/fragments adopt` to move it into a fragment", len(frags))
}

var tagRe = regexp.MustCompile(`^v([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?$`)

// LatestTag answers the highest SemVer tag of tags ("" when none is one).
func LatestTag(tags []string) string {
	best := ""
	for _, t := range tags {
		if tagRe.MatchString(t) && (best == "" || semverLess(best, t)) {
			best = t
		}
	}
	return best
}

func semverLess(a, b string) bool {
	ma, mb := tagRe.FindStringSubmatch(a), tagRe.FindStringSubmatch(b)
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(ma[i])
		y, _ := strconv.Atoi(mb[i])
		if x != y {
			return x < y
		}
	}
	pa, pb := ma[4], mb[4]
	switch {
	case pa == pb:
		return false
	case pa == "":
		return false
	case pb == "":
		return true
	}
	ia, ib := strings.Split(pa, "."), strings.Split(pb, ".")
	for i := 0; i < len(ia) && i < len(ib); i++ {
		if ia[i] == ib[i] {
			continue
		}
		x, ex := strconv.Atoi(ia[i])
		y, ey := strconv.Atoi(ib[i])
		switch {
		case ex == nil && ey == nil:
			return x < y
		case ex == nil:
			return true
		case ey == nil:
			return false
		}
		return ia[i] < ib[i]
	}
	return len(ia) < len(ib)
}

// LatestRelease answers the highest SemVer tag in HEAD's history and rel's
// bytes in it; a checkout without such a tag is an error, never a guess.
func LatestRelease(root, rel string) (string, []byte, error) {
	out, err := git(root, "tag", "--merged", "HEAD")
	if err != nil {
		return "", nil, err
	}
	tag := LatestTag(strings.Fields(string(out)))
	if tag == "" {
		return "", nil, fmt.Errorf("no vX.Y.Z tag in HEAD's history: the released bytes of %s cannot be known", rel)
	}
	b, err := git(root, "show", tag+":"+rel)
	if err != nil {
		return "", nil, err
	}
	return tag, b, nil
}

func git(root string, args ...string) ([]byte, error) {
	var out, errb bytes.Buffer
	cmd := exec.Command("git", append([]string{"-C", root}, args...)...)
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return out.Bytes(), nil
}

// writeFile replaces p through a rename, keeping its mode (0644 when new).
func writeFile(p string, b []byte) error {
	mode := os.FileMode(0o644)
	if st, err := os.Stat(p); err == nil {
		mode = st.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), ".frag-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), p)
}
