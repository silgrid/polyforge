// carries: docs/getting-started.md, docs/zh/getting-started.md, docs/zh.md, docs/install.md, docs/quickstart-developers.md, docs/user-guide.md, README.md

package test

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

func w91Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

func w91Read(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w91Root(t), rel))
	if err != nil {
		t.Fatalf("the newcomer mainline: %s is part of the deliverable and the repo must carry it: %v", rel, err)
	}
	return string(raw)
}

// A wrapped sentence must still match.
func w91Norm(body string) string {
	return regexp.MustCompile(`\s+`).ReplaceAllString(body, " ")
}

func w91Headings(body string) []string {
	var out []string
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "## ") {
			out = append(out, strings.TrimSpace(strings.TrimPrefix(line, "## ")))
		}
	}
	return out
}

// kw matches a heading in any case; a missing section fails the test.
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

// As the release notes and the home page publish it.
const w91InstallLine = "curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh"

var w91CodeSpanRe = regexp.MustCompile("`([^`\n]+)`")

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

// The H1 and the opening paragraphs, where a reader starts.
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

func TestGettingStartedEntryPointersAndModes(t *testing.T) {
	readme := w91Read(t, "README.md")
	try := w91Section(t, readme, "try")
	norm := w91Norm(try)
	if !strings.Contains(norm, "docs/getting-started.md") {
		t.Fatalf("README's Try it section must point at the mainline page (docs/getting-started.md):\n%s", norm)
	}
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
