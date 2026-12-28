package test

// The documentation set under docs/: docs/upgrade.md is append-only, the
// pages are English and carry no private address, and the in-tree pointers
// name them where they are.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/docfrag"
)

// w254Pages is the new/moved doc set (the spec's destinations; the page
// names are the plan's choice, pinned here so the acceptance bar is
// concrete). README.md is the landing page they hang off.
var w254Pages = []string{
	"docs/concepts.md",
	"docs/install.md",
	"docs/quickstart-developers.md",
	"docs/getting-started.md",
	"docs/extending.md",
	"docs/bundles.md",
	"docs/architecture.md",
	"docs/contributing.md",
	"docs/reference/commands.md",
	"docs/reference/config.md",
	"docs/reference/uds-routes.md",
	"docs/reference/failure-codes.md",
	"docs/reference/release.md",
}

// w254PureEnglishPages are the pages of the set that are pure English
// by design: operator-facing pages that quote none of the zh workflow
// vocabulary (the reference pages legitimately carry it — 「过目通过」,
// `## 分析` — and stay under the 25% bar above). For these the bar is
// total: no CJK codepoint anywhere (Chinese
// passages passed the 25% ratio at 1.2%, so the ratio alone never
// catches a stray insert).
var w254PureEnglishPages = []string{
	"docs/getting-started.md",
}

// w254CJKRe matches any CJK codepoint: the CJK blocks (radicals
// through Yi, the CJK punctuation 「」、。 among them), the
// compatibility ideographs and the fullwidth/halfwidth forms (the
// CJK passages use （） ，；：). An em dash (U+2014) is not
// CJK and stays legal.
var w254CJKRe = regexp.MustCompile(`[\x{2e80}-\x{9fff}\x{f900}-\x{faff}\x{ff00}-\x{ffef}]`)

// w254Root answers the repo root (this package's cwd is the repo's
// test/ dir).
func w254Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

// w254Read answers a repo-relative file's body, failing on the named
// path.
func w254Read(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w254Root(t), rel))
	if err != nil {
		t.Fatalf("polyforge#254: read %s: %v", rel, err)
	}
	return string(raw)
}

// w254Page answers one doc-set page's body, failing on the deliverable
// itself when absent or empty — the doc set is this work item's
// deliverable, and every page-content scenario's first assertion is
// that the page exists.
func w254Page(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w254Root(t), rel))
	if err != nil {
		t.Fatalf("polyforge#254: %s is the deliverable — the AI-first documentation set — and the repo must carry it: %v", rel, err)
	}
	if len(raw) == 0 {
		t.Fatalf("polyforge#254: %s is empty: a documentation page is a document, not a placeholder", rel)
	}
	return string(raw)
}

// w254Norm answers the whitespace-normalized body (a wrapped sentence
// still matches).
func w254Norm(body string) string {
	return regexp.MustCompile(`\s+`).ReplaceAllString(body, " ")
}

// w254HeadingRe matches one Markdown heading line (any level); the
// prefix is the heading's '##…' text.
var w254HeadingRe = regexp.MustCompile(`^(#{1,6})\s+(.*)$`)

// w521Section answers the body of the first heading of page whose text
// starts with heading, up to the next heading of its level or above.
func w521Section(page, heading string) string {
	lines := strings.Split(page, "\n")
	for i, l := range lines {
		m := w254HeadingRe.FindStringSubmatch(l)
		if m == nil || !strings.HasPrefix(m[2], heading) {
			continue
		}
		level := len(m[1])
		var b strings.Builder
		for _, l2 := range lines[i+1:] {
			if m2 := w254HeadingRe.FindStringSubmatch(l2); m2 != nil && len(m2[1]) <= level {
				break
			}
			b.WriteString(l2)
			b.WriteByte('\n')
		}
		return b.String()
	}
	return ""
}

// w254UpgradePrefixLen and w254UpgradePrefixSHA256 pin docs/upgrade.md's
// frozen prefix: its first bytes, the whole file as dev.31
// began (every section through the dev.30 one closing the dev.28
// rollback window). An append never moves them. They move only when a
// section inside the prefix that no tag includes yet is corrected in place
// (AGENTS.md, coupled obligations): in that same commit, re-pinned to the
// whole file as the commit leaves it.
const (
	w254UpgradePrefixLen    = 160723
	w254UpgradePrefixSHA256 = "ba3a619ec9814e1fd08b691e5f8f056c61fd439bc69e9b3af0d5271518422af9"
)

// w254UpgradeSectionRe matches the heading every section appended to
// docs/upgrade.md opens with: `## v` and the version's first digit (the
// version itself is the upgrade section version test's concern).
var w254UpgradeSectionRe = regexp.MustCompile(`^## v[0-9]`)

// w254UpgradeAppendOnly answers why raw is not docs/upgrade.md's frozen
// prefix followed only by whole sections, or "" when it is: the prefix's
// bytes unchanged (a rewritten, inserted or deleted byte changes its
// length or sha256), and past it either nothing or a `## v` heading as
// the first non-blank line, with every later `## ` heading a `## v` one.
func w254UpgradeAppendOnly(raw []byte) string {
	if len(raw) < w254UpgradePrefixLen {
		return fmt.Sprintf("docs/upgrade.md is %d bytes, shorter than its frozen %d-byte prefix — an existing byte was deleted (append-only: a change adds whole sections at the end and removes nothing)", len(raw), w254UpgradePrefixLen)
	}
	sum := sha256.Sum256(raw[:w254UpgradePrefixLen])
	if got := hex.EncodeToString(sum[:]); got != w254UpgradePrefixSHA256 {
		return fmt.Sprintf("docs/upgrade.md's first %d bytes, its frozen prefix, changed (sha256 %s, pinned %s) — an existing byte was rewritten or deleted, or a section inserted before the end (append-only: a change adds whole sections at the end)", w254UpgradePrefixLen, got, w254UpgradePrefixSHA256)
	}
	rest := string(raw[w254UpgradePrefixLen:])
	if rest == "" {
		return ""
	}
	lines := strings.Split(rest, "\n")
	i := 0
	for i < len(lines) && strings.TrimSpace(lines[i]) == "" {
		i++
	}
	if i == len(lines) || !w254UpgradeSectionRe.MatchString(lines[i]) {
		got := ""
		if i < len(lines) {
			got = lines[i]
		}
		return fmt.Sprintf("past its frozen prefix docs/upgrade.md must go on with a whole new section, a `## v<version>, …` heading as the first non-blank line, got %q (append-only: an existing section is never extended)", got)
	}
	for _, l := range lines[i+1:] {
		if strings.HasPrefix(l, "## ") && !w254UpgradeSectionRe.MatchString(l) {
			return fmt.Sprintf("past its frozen prefix every docs/upgrade.md section heads with `## v<version>, …`, got %q", l)
		}
	}
	return ""
}

// TestDocSetUpgradeAppendOnly: docs/upgrade.md — per-version upgrade
// records, append-only history — keeps its frozen prefix byte-identical
// and grows only by whole sections at its end, so appending a section
// changes nothing here. The file starts at the first public release, v0.2.0: it was
// replaced once, by owner ruling, when the public line began, and has
// been append-only from that section on. The file is only routed to, from
// the install ops page and the README landing page.
func TestDocSetUpgradeAppendOnly(t *testing.T) {
	// The file as a release assembles it: its fragments are sections too.
	assembled, err := docfrag.Compose(w254Root(t), "docs/upgrade.md")
	if err != nil {
		t.Fatal(err)
	}
	if why := w254UpgradeAppendOnly(assembled); why != "" {
		t.Fatal(why)
	}
	install := w254Norm(w254Page(t, "docs/install.md"))
	if !strings.Contains(install, "upgrade.md") {
		t.Fatalf("docs/install.md is the ops page that routes upgrading — it must link docs/upgrade.md; no upgrade routing exists on the page")
	}
	if readme := w254Norm(w254Read(t, "README.md")); !strings.Contains(readme, "docs/upgrade.md") {
		t.Fatalf("the README landing page must link docs/upgrade.md (upgrade history stays put, routed from the landing page)")
	}
}

// TestDocSetUpgradeAppendOnlyShapes: the check over in-memory copies of the
// file's frozen prefix — one or two sections appended pass; a rewritten
// old byte, a section inserted mid-file, a deleted section, text added to
// the last section without a heading, a blank-only tail and a `## `
// heading without a version past the prefix fail.
func TestDocSetUpgradeAppendOnlyShapes(t *testing.T) {
	raw := w254Read(t, "docs/upgrade.md")
	if len(raw) < w254UpgradePrefixLen {
		t.Fatalf("docs/upgrade.md is shorter than its frozen %d-byte prefix", w254UpgradePrefixLen)
	}
	base := raw[:w254UpgradePrefixLen]
	sec := "\n## v9.9.9, a probe section (polyforge#0)\n\nA probe body.\n"
	mid := strings.Index(base, "\n## v0.2.1")
	first := strings.Index(base, "\n## v0.2.")
	next := strings.Index(base[first+1:], "\n## v")
	if mid < 0 || first < 0 || next < 0 {
		t.Fatal("docs/upgrade.md's frozen prefix lost the v0.2.x headings this test cuts at")
	}
	flipped := []byte(base)
	flipped[100] ^= 0x20
	for _, c := range []struct {
		name, body string
		ok         bool
	}{
		{"the frozen prefix alone", base, true},
		{"one section appended", base + sec, true},
		{"two sections appended", base + sec + strings.Replace(sec, "probe", "second probe", 1), true},
		{"an old byte rewritten", string(flipped) + sec, false},
		{"a section inserted mid-file", base[:mid] + sec + base[mid:], false},
		{"a section deleted", base[:first] + base[first+1+next:], false},
		{"text added to the last section", base + "One more line for the last section.\n", false},
		{"a blank-only tail", base + "\n", false},
		{"a heading without a version", base + sec + "\n## Notes\n\nA note.\n", false},
	} {
		why := w254UpgradeAppendOnly([]byte(c.body))
		if c.ok && why != "" {
			t.Errorf("%s: the append-only check must pass, got %q", c.name, why)
		}
		if !c.ok && why == "" {
			t.Errorf("%s: the append-only check must fail", c.name)
		}
	}
}

// w254PrivateIPRe matches an RFC1918 private IPv4 literal — the class
// of internal identifier the public-tree scrub removed; no doc example
// may carry one.
var w254PrivateIPRe = regexp.MustCompile(`\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b`)

// TestDocSetNewDocsClean: every new/moved page (and the README landing
// page) is English-only, and no example carries an internal identifier
// (a private-network IP literal; the public tree stays clean).
func TestDocSetNewDocsClean(t *testing.T) {
	for _, p := range append(append([]string{"README.md"}, w254Pages...), "docs/user-guide.md") {
		body := w254Page(t, p)
		nonASCII, total := 0, 0
		for _, r := range body {
			total++
			if r > 0x7f {
				nonASCII++
			}
		}
		if nonASCII*4 > total {
			t.Fatalf("%s is English-only (the spec's non-goal: no bilingual pages); %d of %d runes are non-ASCII", p, nonASCII, total)
		}
		if m := w254PrivateIPRe.FindString(body); m != "" {
			t.Fatalf("%s carries an internal identifier — the private-network IP literal %q; the public tree stays clean (no internal hostnames, IPs or keys in any example)", p, m)
		}
	}
	for _, p := range w254PureEnglishPages {
		body := w254Page(t, p)
		if m := w254CJKRe.FindStringIndex(body); m != nil {
			line := 1 + strings.Count(body[:m[0]], "\n")
			t.Fatalf("%s is a pure-English page — no CJK codepoint anywhere (the 25%% bar passed #176's Chinese passages at 1.2%%, polyforge#163): first at line %d: %q", p, line, string([]rune(body[m[0]:])[0]))
		}
	}
}

// TestDocSetInTreePointersFollowMoves: the in-tree surfaces that pointed
// at the moved README sections point at the new locations — the CLI's
// extension-point strings (`pf help extensions` names docs/extending.md),
// the skill's extensions fragment, the lanes' budget references,
// and the design reference's contributing pointer.
func TestDocSetInTreePointersFollowMoves(t *testing.T) {
	var stale []string
	if cli := w254Read(t, "apps/pf/src/kernel/command.ts"); !strings.Contains(cli, "docs/extending.md") {
		stale = append(stale, "apps/pf/src/kernel/command.ts's extension-point pointer strings still name no docs/extending.md location")
	}
	if ext := w254Read(t, "skills/polyforge/verbs/extensions.md"); !strings.Contains(ext, "docs/extending.md") {
		stale = append(stale, "skills/polyforge/verbs/extensions.md points at no docs/extending.md location")
	}
	lanes, err := fs.Glob(os.DirFS(w254Root(t)), "workflows/*/LANE.md")
	if err != nil || len(lanes) != 4 {
		t.Fatalf("glob workflows/*/LANE.md: %v (%d lanes, want 4)", err, len(lanes))
	}
	for _, lane := range lanes {
		if strings.Contains(w254Page(t, lane), "README, `pf daemon` flags") {
			stale = append(stale, lane+" still points its daemon-flag budget at README")
		}
	}
	if ref := w254Read(t, "docs/design/polyforge-vnext/reference.md"); !strings.Contains(ref, "docs/contributing.md") {
		stale = append(stale, "docs/design/polyforge-vnext/reference.md's change-coverage pointer still names no docs/contributing.md location")
	}
	if len(stale) > 0 {
		t.Fatalf("every in-tree inbound link must follow the moved content to its new location — stale pointers:\n%s", strings.Join(stale, "\n"))
	}
	// the wired surface, driven for real: `pf help extensions` — the
	// discovery chain chat → skill → help → docs — names the new
	// extension-point home.
	out, err := exec.Command(filepath.Join(v1Bins(t), "pf"), "help", "extensions").Output()
	if err != nil {
		t.Fatalf("pf help extensions: %v", err)
	}
	if !strings.Contains(string(out), "docs/extending.md") {
		t.Fatalf("`pf help extensions` must point its extension topics at docs/extending.md (the wired discovery surface follows the move); its output names no such location:\n%s", out)
	}
}
