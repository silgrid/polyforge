// Command commentlint finds provenance in code comments — work item
// numbers, ruling dates, version provenance — on the comment lines a change
// adds or edits. Comments state why and the constraints; history and
// provenance belong in the tracker (AGENTS.md, "Comments").
//
//	go run ./tools/commentlint <base> <head>   judge the comment lines head adds or edits since base
//	go run ./tools/commentlint -all <rev>      count every comment line of rev's tree per rule (a backlog; exit 0)
//	go run ./tools/commentlint -all-check <rev>
//	                                           the same count, failing when a comment line hits a fail rule
//	go run ./tools/commentlint -ticket-ref <rev> <title>
//	                                           require a work item number in a pull request title
//
// It reads the commits' trees, never the working tree. The rules are the
// repository's, .polyforge/comment-lint.conf in the judged tree:
//
//	fail=<name>|<regexp>   a hit fails the run
//	warn=<name>|<regexp>   a hit is reported only
//	allow=<regexp>         text taken out before matching (a public upstream link)
//	include=<glob>         judge only matching paths (default: every path)
//	exclude=<glob>         never judge matching paths (* within a segment, ** across)
//
// A comment line carrying "provenance-ok: <reason>" is not judged; the
// marker without a reason fails. Under GitHub Actions the findings are
// annotations. Exit 0 when nothing fails, 1 when a rule fails, 2 when the
// revisions or the rules cannot be read.
//
// The whole-tree forms judge product code and tests alike with the same
// rules: -all reports the backlog (per rule, per directory, per file) and
// exits 0, so the local gate can run it while the old comments are being
// cleaned (its Q.comment-lint-all row, tools/gate/groups.tsv); -all-check
// answers the same count and exits 1 on every comment line a fail rule
// hits — the row the gate switches to once the cleanup is done.
//
// -ticket-ref turns the rules named "ticket" around: the title passes when
// one of them matches it (after the allow= patterns are taken out), so a
// pull request title and a comment agree on what a work item number is.
// pf CI's ticket-ref job (.github/workflows/pf-ticket-ref.yml) runs it with the base branch's conf, which the
// pull request itself cannot loosen. Exit 0 on a match, 1 without one, 2
// when rev, its conf or a ticket rule is missing: a required check that
// passes everything would protect nothing.
package main

import (
	"bufio"
	"bytes"
	"flag"
	"fmt"
	"go/scanner"
	"go/token"
	"io"
	"os"
	"os/exec"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

const confPath = ".polyforge/comment-lint.conf"

// suppress marks a comment line the author vouches for; its reason is the
// rest of the line.
const suppress = "provenance-ok:"

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

type rule struct {
	name string
	fail bool
	re   *regexp.Regexp
}

type conf struct {
	rules            []rule
	allow            []*regexp.Regexp
	include, exclude []*regexp.Regexp
}

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("commentlint", flag.ContinueOnError)
	fs.SetOutput(stderr)
	all := fs.Bool("all", false, "count every comment line of one revision's tree")
	allCheck := fs.Bool("all-check", false, "the same count over the whole tree, failing when a comment line breaks a fail rule")
	ticketRef := fs.Bool("ticket-ref", false, "require a work item number in a pull request title")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	revs := fs.Args()
	const usage = "usage: commentlint <base> <head> | commentlint -all <rev> | commentlint -all-check <rev> | commentlint -ticket-ref <rev> <title>"
	if (*all && *allCheck) || (*all && *ticketRef) || (*allCheck && *ticketRef) {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	if *ticketRef {
		if len(revs) != 2 {
			fmt.Fprintln(stderr, "usage: commentlint -ticket-ref <rev> <title>")
			return 2
		}
		return titleRef(revs[0], revs[1], stdout, stderr)
	}
	if (*all || *allCheck) && len(revs) != 1 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	if !*all && !*allCheck && len(revs) != 2 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	tree := revs[len(revs)-1]
	c, ok, err := loadConf(tree)
	if err != nil {
		fmt.Fprintln(stderr, "commentlint:", err)
		return 2
	}
	if !ok || len(c.rules) == 0 {
		fmt.Fprintf(stdout, "commentlint: %s in %s declares no rule; nothing to judge\n", confPath, tree)
		return 0
	}
	if *all || *allCheck {
		s, err := scanAll(c, tree)
		if err != nil {
			fmt.Fprintln(stderr, "commentlint:", err)
			return 2
		}
		if *all {
			return s.count(c, tree, stdout)
		}
		return s.check(c, tree, stdout)
	}
	return judge(c, revs[0], revs[1], stdout, stderr)
}

func titleRef(rev, title string, stdout, stderr io.Writer) int {
	c, ok, err := loadConf(rev)
	if err != nil {
		fmt.Fprintln(stderr, "commentlint:", err)
		return 2
	}
	var tickets []*regexp.Regexp
	for _, r := range c.rules {
		if r.name == "ticket" {
			tickets = append(tickets, r.re)
		}
	}
	if !ok || len(tickets) == 0 {
		fmt.Fprintf(stderr, "commentlint: %s in %s declares no ticket rule; a title cannot be judged\n", confPath, rev)
		return 2
	}
	text := title
	for _, re := range c.allow {
		text = re.ReplaceAllString(text, " ")
	}
	for _, re := range tickets {
		if m := re.FindString(text); m != "" {
			m = strings.TrimLeftFunc(m, func(r rune) bool { return r != '#' && !unicode.IsLetter(r) && !unicode.IsDigit(r) })
			fmt.Fprintf(stdout, "ticket-ref: the title names %q\n", m)
			return 0
		}
	}
	msg := fmt.Sprintf("ticket-ref: the pull request title names no work item (a ticket rule of %s in %s); add one, e.g. polyforge#<n>: <summary>", confPath, rev)
	if os.Getenv("GITHUB_ACTIONS") == "true" {
		fmt.Fprintf(stdout, "::error::%s\n", msg)
	} else {
		fmt.Fprintln(stdout, msg)
	}
	return 1
}

func loadConf(rev string) (conf, bool, error) {
	var c conf
	if _, err := gitOut("cat-file", "-e", rev+":"+confPath); err != nil {
		if _, verr := gitOut("rev-parse", "--verify", "--quiet", rev+"^{commit}"); verr != nil {
			return c, false, fmt.Errorf("cannot read revision %s", rev)
		}
		return c, false, nil
	}
	b, err := gitOut("show", rev+":"+confPath)
	if err != nil {
		return c, false, err
	}
	for n, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		at := fmt.Sprintf("%s:%d", confPath, n+1)
		k, v, found := strings.Cut(line, "=")
		if !found {
			return c, false, fmt.Errorf("%s: want key=value, got %q", at, line)
		}
		switch k {
		case "fail", "warn":
			name, expr, found := strings.Cut(v, "|")
			if !found || name == "" || expr == "" {
				return c, false, fmt.Errorf("%s: %s= wants <name>|<regexp>", at, k)
			}
			re, err := regexp.Compile(expr)
			if err != nil {
				return c, false, fmt.Errorf("%s: %v", at, err)
			}
			c.rules = append(c.rules, rule{name: name, fail: k == "fail", re: re})
		case "allow":
			re, err := regexp.Compile(v)
			if err != nil {
				return c, false, fmt.Errorf("%s: %v", at, err)
			}
			c.allow = append(c.allow, re)
		case "include":
			c.include = append(c.include, globRe(v))
		case "exclude":
			c.exclude = append(c.exclude, globRe(v))
		default:
			return c, false, fmt.Errorf("%s: unknown key %q", at, k)
		}
	}
	return c, true, nil
}

// globRe compiles a path glob: ** spans directories, * and ? stay within one.
func globRe(g string) *regexp.Regexp {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(g); i++ {
		switch {
		case strings.HasPrefix(g[i:], "**/"):
			b.WriteString("(.*/)?")
			i += 2
		case strings.HasPrefix(g[i:], "**"):
			b.WriteString(".*")
			i++
		case g[i] == '*':
			b.WriteString("[^/]*")
		case g[i] == '?':
			b.WriteString("[^/]")
		default:
			b.WriteString(regexp.QuoteMeta(g[i : i+1]))
		}
	}
	b.WriteString("$")
	return regexp.MustCompile(b.String())
}

func (c conf) judged(p string) bool {
	for _, re := range c.exclude {
		if re.MatchString(p) {
			return false
		}
	}
	if len(c.include) == 0 {
		return true
	}
	for _, re := range c.include {
		if re.MatchString(p) {
			return true
		}
	}
	return false
}

// hits answers, in the conf's order, the rules a comment line hits, after
// the allow patterns are taken out; a line marked "provenance-ok: <reason>"
// hits none, the marker without a reason hits the suppression failure.
func (c conf) hits(text string) []rule {
	if i := strings.Index(text, suppress); i >= 0 {
		reason := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(text[i+len(suppress):]), "*/"))
		if reason == "" {
			return []rule{{name: "suppression without a reason", fail: true}}
		}
		return nil
	}
	for _, re := range c.allow {
		text = re.ReplaceAllString(text, " ")
	}
	var hs []rule
	for _, r := range c.rules {
		if r.re.MatchString(text) {
			hs = append(hs, r)
		}
	}
	return hs
}

// verdict judges one comment line: the failing rule's name, else the
// warning rule's, else "".
func (c conf) verdict(text string) (name string, fail bool) {
	hs := c.hits(text)
	for _, r := range hs {
		if r.fail {
			return r.name, true
		}
	}
	for _, r := range hs {
		if !r.fail {
			return r.name, false
		}
	}
	return "", false
}

func judge(c conf, base, head string, stdout, stderr io.Writer) int {
	added, err := addedLines(base, head)
	if err != nil {
		fmt.Fprintln(stderr, "commentlint:", err)
		return 2
	}
	var paths []string
	for p := range added {
		if c.judged(p) && lang(p, nil) != "" {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	blobs, err := readBlobs(head, paths)
	if err != nil {
		fmt.Fprintln(stderr, "commentlint:", err)
		return 2
	}
	gh := os.Getenv("GITHUB_ACTIONS") == "true"
	fails, warns := 0, 0
	for _, p := range paths {
		cm := comments(p, blobs[p])
		var lines []int
		for n := range added[p] {
			if _, ok := cm[n]; ok {
				lines = append(lines, n)
			}
		}
		sort.Ints(lines)
		for _, n := range lines {
			name, fail := c.verdict(cm[n])
			if name == "" {
				continue
			}
			text := trunc(strings.TrimSpace(cm[n]))
			switch {
			case gh && fail:
				fmt.Fprintf(stdout, "::error file=%s,line=%d::comment provenance (%s): %s\n", p, n, name, text)
			case gh:
				fmt.Fprintf(stdout, "::warning file=%s,line=%d::comment provenance (%s): %s\n", p, n, name, text)
			case fail:
				fmt.Fprintf(stdout, "%s:%d: comment provenance (%s): %s\n", p, n, name, text)
			default:
				fmt.Fprintf(stdout, "%s:%d: warning: comment provenance (%s): %s\n", p, n, name, text)
			}
			if fail {
				fails++
			} else {
				warns++
			}
		}
	}
	fmt.Fprintf(stdout, "commentlint: %d failing and %d warning comment line(s) among the lines %s adds or edits since %s (%s)\n", fails, warns, head, base, confPath)
	if fails > 0 {
		fmt.Fprintln(stdout, "commentlint: a comment states why and the constraints; move the provenance to the work item, or mark a needed one `provenance-ok: <reason>`")
		return 1
	}
	return 0
}

// fullHit is one comment line a fail rule hits in the whole tree: where,
// by which rule, and the line's text.
type fullHit struct {
	path       string
	line       int
	rule, text string
}

// areaCount splits one area's comment lines carrying provenance into the
// ones a fail rule hits and the ones only a warning does.
type areaCount struct{ fails, warns int }

// fullScan is one revision's whole tree judged comment line by comment
// line, with the change mode's verdict: hits counts the lines carrying
// provenance; rule counts per rule, file and dir per area, and failing
// collects the lines a fail rule hits, the count the checking form fails
// on. A line marked "provenance-ok: <reason>" counts nowhere, the marker
// without a reason as a failure.
type fullScan struct {
	rule               map[string]int
	file, dir          map[string]areaCount
	hits, fails, warns int
	failing            []fullHit
}

// count reports the whole tree's backlog and exits 0: the local gate
// records the numbers while the old comments are being cleaned.
func (s *fullScan) count(c conf, rev string, stdout io.Writer) int {
	fmt.Fprintf(stdout, "commentlint -all %s: %d comment line(s) in %d file(s) carry provenance\n", rev, s.hits, len(s.file))
	s.report(c, stdout)
	return 0
}

// check reports the same count and fails when any comment line hits a fail
// rule: the form the gate switches to once the cleanup is done.
func (s *fullScan) check(c conf, rev string, stdout io.Writer) int {
	fmt.Fprintf(stdout, "commentlint -all-check %s: %d failing and %d warning comment line(s) among %d line(s) in %d file(s) carrying provenance (%s)\n", rev, s.fails, s.warns, s.hits, len(s.file), confPath)
	for i, h := range s.failing {
		if i == 40 {
			fmt.Fprintf(stdout, "… %d more failing line(s)\n", len(s.failing)-40)
			break
		}
		fmt.Fprintf(stdout, "%s:%d: comment provenance (%s): %s\n", h.path, h.line, h.rule, trunc(h.text))
	}
	s.report(c, stdout)
	if s.fails == 0 {
		return 0
	}
	fmt.Fprintln(stdout, "commentlint: a comment states why and the constraints; move the provenance to the work item, or mark a needed one `provenance-ok: <reason>`")
	return 1
}

// trunc answers a finding's text capped at 160 bytes.
func trunc(s string) string {
	if len(s) > 160 {
		return s[:160] + "…"
	}
	return s
}

// report writes the backlog's tables: rules in the conf's order (a
// synthetic failure, the suppression marker without a reason, after them),
// then the directories (a lane's worth of work) and the files, each by
// failing lines first, warning ones second.
func (s *fullScan) report(c conf, w io.Writer) {
	fmt.Fprintf(w, "rule\tlines\n")
	seen := map[string]bool{}
	for _, r := range c.rules {
		if n, ok := s.rule[r.name]; ok && !seen[r.name] {
			fmt.Fprintf(w, "%s\t%d\n", r.name, n)
			seen[r.name] = true
		}
	}
	var extra []string
	for name := range s.rule {
		if !seen[name] {
			extra = append(extra, name)
		}
	}
	sort.Strings(extra)
	for _, name := range extra {
		fmt.Fprintf(w, "%s\t%d\n", name, s.rule[name])
	}
	fmt.Fprintf(w, "dir\tfailing\twarning\n")
	for _, d := range sortedAreas(s.dir) {
		fmt.Fprintf(w, "%s\t%d\t%d\n", d, s.dir[d].fails, s.dir[d].warns)
	}
	fmt.Fprintf(w, "file\tfailing\twarning\n")
	files := sortedAreas(s.file)
	for i, f := range files {
		if i == 40 {
			fmt.Fprintf(w, "… %d more file(s)\n", len(files)-40)
			break
		}
		fmt.Fprintf(w, "%s\t%d\t%d\n", f, s.file[f].fails, s.file[f].warns)
	}
}

// scanAll walks rev's whole tree, judging every comment line of the paths
// the conf does not exclude (product code and tests).
func scanAll(c conf, rev string) (*fullScan, error) {
	out, err := gitOut("ls-tree", "-r", "--name-only", "-z", rev)
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, p := range strings.Split(strings.TrimRight(string(out), "\x00"), "\x00") {
		if p != "" && c.judged(p) && lang(p, nil) != "" {
			paths = append(paths, p)
		}
	}
	blobs, err := readBlobs(rev, paths)
	if err != nil {
		return nil, err
	}
	s := &fullScan{rule: map[string]int{}, file: map[string]areaCount{}, dir: map[string]areaCount{}}
	for _, p := range paths {
		cm := comments(p, blobs[p])
		var lines []int
		for n := range cm {
			lines = append(lines, n)
		}
		sort.Ints(lines)
		for _, n := range lines {
			hs := c.hits(cm[n])
			if len(hs) == 0 {
				continue
			}
			var fr rule
			for _, r := range hs {
				s.rule[r.name]++
				if fr.name == "" && r.fail {
					fr = r
				}
			}
			s.hits++
			fail := fr.name != ""
			if fail {
				s.fails++
				s.failing = append(s.failing, fullHit{p, n, fr.name, strings.TrimSpace(cm[n])})
			} else {
				s.warns++
			}
			bump(s.file, p, fail)
			bump(s.dir, dirOf(p), fail)
		}
	}
	sort.Slice(s.failing, func(i, j int) bool {
		if s.failing[i].path != s.failing[j].path {
			return s.failing[i].path < s.failing[j].path
		}
		return s.failing[i].line < s.failing[j].line
	})
	return s, nil
}

// dirOf answers the area a path's counts roll up to: the first two
// segments of its directory, a shorter directory itself, "." at the root.
func dirOf(p string) string {
	d := path.Dir(p)
	if d == "." {
		return "."
	}
	if segs := strings.SplitN(d, "/", 3); len(segs) == 3 {
		return segs[0] + "/" + segs[1]
	}
	return d
}

// bump adds one comment line to an area's count, on the failing or the
// warning side.
func bump(areas map[string]areaCount, k string, fail bool) {
	a := areas[k]
	if fail {
		a.fails++
	} else {
		a.warns++
	}
	areas[k] = a
}

// sortedAreas answers the keys by failing lines first, warning ones
// second, then by name.
func sortedAreas(counts map[string]areaCount) []string {
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := counts[keys[i]], counts[keys[j]]
		if a.fails != b.fails {
			return a.fails > b.fails
		}
		if a.warns != b.warns {
			return a.warns > b.warns
		}
		return keys[i] < keys[j]
	})
	return keys
}

var hunkRe = regexp.MustCompile(`^@@ -[0-9]+(?:,[0-9]+)? \+([0-9]+)(?:,([0-9]+))? @@`)

// addedLines answers, per path of head, the line numbers head adds or edits since base.
func addedLines(base, head string) (map[string]map[int]bool, error) {
	out, err := gitOut("-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=AMR", "-M", base, head)
	if err != nil {
		return nil, err
	}
	res := map[string]map[int]bool{}
	cur := ""
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		switch {
		case strings.HasPrefix(line, "+++ "):
			cur = strings.TrimPrefix(strings.TrimPrefix(line, "+++ "), "b/")
			if line == "+++ /dev/null" {
				cur = ""
			}
		case strings.HasPrefix(line, "@@ ") && cur != "":
			m := hunkRe.FindStringSubmatch(line)
			if m == nil {
				continue
			}
			start, _ := strconv.Atoi(m[1])
			count := 1
			if m[2] != "" {
				count, _ = strconv.Atoi(m[2])
			}
			if res[cur] == nil {
				res[cur] = map[int]bool{}
			}
			for n := start; n < start+count; n++ {
				res[cur][n] = true
			}
		}
	}
	return res, sc.Err()
}

// readBlobs answers rev's bytes of each path (one git cat-file --batch).
func readBlobs(rev string, paths []string) (map[string][]byte, error) {
	res := map[string][]byte{}
	if len(paths) == 0 {
		return res, nil
	}
	cmd := exec.Command("git", "cat-file", "--batch")
	var in bytes.Buffer
	for _, p := range paths {
		fmt.Fprintf(&in, "%s:%s\n", rev, p)
	}
	cmd.Stdin = &in
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("git cat-file --batch: %v", err)
	}
	r := bufio.NewReader(bytes.NewReader(out))
	for _, p := range paths {
		hdr, err := r.ReadString('\n')
		if err != nil {
			return nil, fmt.Errorf("git cat-file --batch: %v", err)
		}
		f := strings.Fields(hdr)
		if len(f) == 2 && f[1] == "missing" {
			continue
		}
		if len(f) != 3 {
			return nil, fmt.Errorf("git cat-file --batch: header %q", hdr)
		}
		size, _ := strconv.Atoi(f[2])
		b := make([]byte, size+1)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, fmt.Errorf("git cat-file --batch: %v", err)
		}
		if f[1] == "blob" {
			res[p] = b[:size]
		}
	}
	return res, nil
}

func gitOut(args ...string) ([]byte, error) {
	var out, errb bytes.Buffer
	cmd := exec.Command("git", args...)
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(errb.String()))
	}
	return out.Bytes(), nil
}

// lang names the comment syntax of a path ("" when it has none we read);
// with src nil a file without an extension answers "maybe" (its shebang decides).
func lang(p string, src []byte) string {
	base := path.Base(p)
	switch base {
	case "Makefile", "Dockerfile", "Containerfile", ".gitignore", ".dockerignore":
		return "hash"
	}
	switch ext := path.Ext(base); ext {
	case ".go":
		return "go"
	case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts":
		return "js"
	case ".kt", ".kts", ".swift", ".java", ".c", ".h", ".cc", ".cpp", ".rs", ".gradle":
		return "clike"
	case ".css", ".scss", ".less":
		return "css"
	case ".sh", ".bash", ".zsh", ".py", ".pyi", ".yaml", ".yml", ".toml", ".conf", ".cfg", ".ini", ".rb", ".pl", ".mk", ".tf", ".dockerignore":
		return "hash"
	case ".sql":
		return "sql"
	case "":
		if src == nil {
			return "maybe"
		}
		if bytes.HasPrefix(src, []byte("#!")) {
			first, _, _ := bytes.Cut(src, []byte("\n"))
			if bytes.Contains(first, []byte("sh")) || bytes.Contains(first, []byte("python")) {
				return "hash"
			}
		}
	}
	return ""
}

// comments answers, per 1-based line, the comment text on it.
func comments(p string, src []byte) map[int]string {
	out := map[int]string{}
	add := func(line int, text string) {
		if prev, ok := out[line]; ok {
			out[line] = prev + " " + text
		} else {
			out[line] = text
		}
	}
	// addSpan records text starting on line, split at its newlines.
	addSpan := func(line int, text string) {
		for i, part := range strings.Split(text, "\n") {
			if part != "" {
				add(line+i, part)
			}
		}
	}
	switch l := lang(p, src); l {
	case "go":
		fset := token.NewFileSet()
		file := fset.AddFile(p, -1, len(src))
		var s scanner.Scanner
		s.Init(file, src, func(token.Position, string) {}, scanner.ScanComments)
		for {
			pos, tok, lit := s.Scan()
			if tok == token.EOF {
				break
			}
			if tok == token.COMMENT {
				addSpan(fset.Position(pos).Line, lit)
			}
		}
	case "js", "clike", "css", "sql":
		scanC(src, l, addSpan)
	case "hash":
		scanHash(src, strings.HasSuffix(p, ".py") || strings.HasSuffix(p, ".pyi") || bytes.Contains(firstLine(src), []byte("python")),
			strings.HasSuffix(p, ".sh") || strings.HasSuffix(p, ".bash") || bytes.HasPrefix(src, []byte("#!")), addSpan)
	}
	return out
}

func firstLine(src []byte) []byte {
	l, _, _ := bytes.Cut(src, []byte("\n"))
	return l
}

// scanC reads C-family comments: // to the end of the line (not in css),
// /* … */ (and -- in sql), skipping string literals and, in js, template
// literals with their ${…} expressions.
func scanC(src []byte, l string, addSpan func(int, string)) {
	line := 1
	var stack []int // template frames: -1 inside the literal, ≥0 the brace depth of a ${…} expression
	n := len(src)
	for i := 0; i < n; i++ {
		ch := src[i]
		if len(stack) > 0 && stack[len(stack)-1] < 0 { // inside a template literal
			switch {
			case ch == '\n':
				line++
			case ch == '\\':
				if i+1 < n && src[i+1] == '\n' {
					line++
				}
				i++
			case ch == '`':
				stack = stack[:len(stack)-1]
			case ch == '$' && i+1 < n && src[i+1] == '{':
				stack = append(stack, 0)
				i++
			}
			continue
		}
		switch {
		case ch == '\n':
			line++
		case ch == '/' && i+1 < n && src[i+1] == '/' && l != "css",
			ch == '-' && i+1 < n && src[i+1] == '-' && l == "sql":
			j := i
			for j < n && src[j] != '\n' {
				j++
			}
			addSpan(line, string(src[i:j]))
			i = j - 1
		case ch == '/' && i+1 < n && src[i+1] == '*':
			j := bytes.Index(src[i+2:], []byte("*/"))
			end := n
			if j >= 0 {
				end = i + 2 + j + 2
			}
			text := string(src[i:end])
			addSpan(line, text)
			line += strings.Count(text, "\n")
			i = end - 1
		case ch == '\'' || ch == '"':
			j := i + 1
			for j < n && src[j] != ch && src[j] != '\n' {
				if src[j] == '\\' {
					j++
					if j < n && src[j] == '\n' {
						line++ // a continued literal
					}
				}
				j++
			}
			if j < n && src[j] == '\n' {
				j-- // an unterminated literal ends at its line
			}
			i = j
		case ch == '`' && l == "js":
			stack = append(stack, -1)
		case ch == '{' && len(stack) > 0:
			stack[len(stack)-1]++
		case ch == '}' && len(stack) > 0:
			if stack[len(stack)-1] == 0 {
				stack = stack[:len(stack)-1] // back inside the literal
			} else {
				stack[len(stack)-1]--
			}
		}
	}
}

// scanHash reads # comments: a # outside quotes at the start of a line or
// after a blank. Python's triple-quoted strings and shell's multi-line
// quotes carry over lines; elsewhere a quote ends with its line.
func scanHash(src []byte, python, shell bool, addSpan func(int, string)) {
	line := 1
	n := len(src)
	var quote string
	for i := 0; i < n; i++ {
		ch := src[i]
		if quote != "" {
			switch {
			case ch == '\n':
				line++
				if !python && !shell {
					quote = ""
				}
			case ch == '\\' && quote != "'":
				if i+1 < n && src[i+1] == '\n' {
					line++
				}
				i++
			case strings.HasPrefix(string(src[i:min(n, i+len(quote))]), quote):
				i += len(quote) - 1
				quote = ""
			}
			continue
		}
		switch {
		case ch == '\n':
			line++
		case ch == '#' && (i == 0 || src[i-1] == ' ' || src[i-1] == '\t' || src[i-1] == '\n'):
			j := i
			for j < n && src[j] != '\n' {
				j++
			}
			addSpan(line, string(src[i:j]))
			i = j - 1
		case python && (bytes.HasPrefix(src[i:], []byte(`"""`)) || bytes.HasPrefix(src[i:], []byte(`'''`))):
			quote = string(src[i : i+3])
			i += 2
		case ch == '\'' || ch == '"':
			quote = string(ch)
		case ch == '\\':
			if i+1 < n && src[i+1] == '\n' {
				line++
			}
			i++
		}
	}
}
