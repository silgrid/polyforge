// carries: docs/getting-started.md, docs/zh/getting-started.md, docs/zh.md, docs/install.md, docs/quickstart-developers.md, docs/user-guide.md, README.md

package test

// The newcomer mainline, docs/getting-started.md: its Chinese version keeps
// step with it, and every other entry points at it.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// w91Root answers the repo root (this package's cwd is the repo's test/ dir).
func w91Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

// w91Read answers a repo-relative file's body, failing on the named path.
func w91Read(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w91Root(t), rel))
	if err != nil {
		t.Fatalf("the newcomer mainline: %s is part of the deliverable and the repo must carry it: %v", rel, err)
	}
	return string(raw)
}

// w91Norm answers the whitespace-normalized body (a wrapped sentence still
// pairs; the w218/w241 convention).
func w91Norm(body string) string {
	return regexp.MustCompile(`\s+`).ReplaceAllString(body, " ")
}

// w91Headings answers the page's '## ' headings in document order.
func w91Headings(body string) []string {
	var out []string
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "## ") {
			out = append(out, strings.TrimSpace(strings.TrimPrefix(line, "## ")))
		}
	}
	return out
}

// w91Section answers the body of the first '## ' section whose heading
// carries kw (case-insensitive), from that heading line to the next '## '
// heading line. A missing section fails loudly: the assertion's subject must
// exist.
func w91Section(t *testing.T, body, kw string) string {
	t.Helper()
	var sec []string
	in := false
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "## ") {
			if in {
				break
			}
			in = regexp.MustCompile(`(?i)\b` + kw + `\b`).MatchString(line)
			continue
		}
		if in {
			sec = append(sec, line)
		}
	}
	if !in {
		t.Fatalf("the mainline page needs a '## ' section carrying %q — it is an assertion's subject", kw)
	}
	return strings.Join(sec, "\n")
}

// w91InstallLine is the Mac app's install line, as the release notes and
// the home page publish it.
const w91InstallLine = "curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh"

// w91CodeSpanRe matches one inline code span.
var w91CodeSpanRe = regexp.MustCompile("`([^`\n]+)`")

// w91PfSpans answers the sorted distinct inline code spans that are pf
// commands.
func w91PfSpans(body string) []string {
	seen := map[string]bool{}
	for _, m := range w91CodeSpanRe.FindAllStringSubmatch(body, -1) {
		if strings.HasPrefix(m[1], "pf ") {
			seen[m[1]] = true
		}
	}
	out := make([]string, 0, len(seen))
	for s := range seen {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// TestGettingStartedChineseCounterpart: docs/zh/getting-started.md is the mainline's
// Chinese version: it links back to the
// English page, has the same '## ' sections, carries the same install line
// and exactly the same pf commands, uses the product names, and every
// relative link it carries resolves.
func TestGettingStartedChineseCounterpart(t *testing.T) {
	en := w91Read(t, "docs/getting-started.md")
	zh := w91Read(t, "docs/zh/getting-started.md")
	if !strings.Contains(zh, "](../getting-started.md)") {
		t.Fatalf("the Chinese page must link its English original (../getting-started.md)")
	}
	if e, z := len(w91Headings(en)), len(w91Headings(zh)); e != z {
		t.Fatalf("the Chinese page mirrors the English one section for section — %d '## ' sections against %d:\nen: %s\nzh: %s", z, e, strings.Join(w91Headings(en), " | "), strings.Join(w91Headings(zh), " | "))
	}
	if !strings.Contains(zh, w91InstallLine) {
		t.Fatalf("the Chinese page must carry the same install line %q", w91InstallLine)
	}
	if e, z := w91PfSpans(en), w91PfSpans(zh); strings.Join(e, "\n") != strings.Join(z, "\n") {
		t.Fatalf("the Chinese page carries exactly the English page's pf commands:\nen: %q\nzh: %q", e, z)
	}
	for _, name := range []string{"主机", "本机", "远程主机", "内置 AIHub", "「AIHub · 项目」"} {
		if !strings.Contains(zh, name) {
			t.Fatalf("the Chinese page uses the product's names — it never says %s", name)
		}
	}
	dir := filepath.Join(w91Root(t), "docs", "zh")
	for _, m := range regexp.MustCompile(`\]\(([^)\s]+)\)`).FindAllStringSubmatch(zh, -1) {
		target := m[1]
		if strings.Contains(target, "://") || strings.HasPrefix(target, "#") {
			continue
		}
		if i := strings.Index(target, "#"); i >= 0 {
			target = target[:i]
		}
		if _, err := os.Stat(filepath.Join(dir, target)); err != nil {
			t.Fatalf("the Chinese page's link %q must resolve: %v", m[1], err)
		}
	}
}

// w91BeforeFirstH2 answers the page's body up to its first '## ' heading:
// the H1 and the opening paragraphs, where a reader starts.
func w91BeforeFirstH2(body string) string {
	var out []string
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "## ") {
			break
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// TestGettingStartedEntryPointersAndModes: every entry points at the mainline — the
// README's Try it and Documentation list, docs/zh.md's routing table, the
// two host pages labelled as the host installation, the developer page
// labelled as the from-source path, and the user guide's opening — and every
// relative link resolves to the real page.
func TestGettingStartedEntryPointersAndModes(t *testing.T) {
	readme := w91Read(t, "README.md")
	try := w91Section(t, readme, "try")
	norm := w91Norm(try)
	if !strings.Contains(norm, "docs/getting-started.md") {
		t.Fatalf("README's Try it section must point at the mainline page (docs/getting-started.md):\n%s", norm)
	}
	// The from-zero tutorial lives on the mainline page; the README does not
	// restate it.
	if regexp.MustCompile(`pf\s+file\s+create`).MatchString(norm) {
		t.Fatalf("README's Try it section must not restate the from-zero tutorial (pf file create belongs on the mainline page):\n%s", norm)
	}
	docs := w91Norm(w91Section(t, readme, "documentation"))
	if !strings.Contains(docs, "docs/getting-started.md") {
		t.Fatalf("README's Documentation list must name the mainline page (docs/getting-started.md):\n%s", docs)
	}
	zhRoute := w91Norm(w91Read(t, "docs/zh.md"))
	for _, target := range []string{"](getting-started.md)", "](zh/getting-started.md)"} {
		if !strings.Contains(zhRoute, target) {
			t.Fatalf("docs/zh.md's routing table must route the newcomer mainline and its Chinese version — it never links %s", target)
		}
	}

	for _, c := range []struct{ rel, label string }{
		{"docs/install.md", "Host installation"},
		{"docs/quickstart-developers.md", "from source"},
	} {
		top := w91Norm(w91BeforeFirstH2(w91Read(t, c.rel)))
		if !regexp.MustCompile(`(?i)` + c.label).MatchString(top) {
			t.Fatalf("%s must open labelled %q — the reader has to know which path the page installs:\n%s", c.rel, c.label, top)
		}
		if !strings.Contains(top, "getting-started.md") {
			t.Fatalf("%s must point the newcomer at the Mac app mainline page (getting-started.md):\n%s", c.rel, top)
		}
	}

	// Every pointer resolves to the real page under its own directory.
	for _, c := range []struct{ rel, target string }{
		{"README.md", "docs/getting-started.md"},
		{"docs/zh.md", "getting-started.md"},
		{"docs/zh.md", "zh/getting-started.md"},
		{"docs/install.md", "getting-started.md"},
		{"docs/quickstart-developers.md", "getting-started.md"},
		{"docs/user-guide.md", "getting-started.md"},
	} {
		dir := filepath.Dir(filepath.Join(w91Root(t), c.rel))
		if _, err := os.Stat(filepath.Join(dir, c.target)); err != nil {
			t.Fatalf("%s's link %q must resolve to a real page: %v", c.rel, c.target, err)
		}
	}
}
