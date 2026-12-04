// carries: docs/getting-started.md, docs/zh/getting-started.md, docs/zh.md, docs/install.md, docs/quickstart-macos.md, docs/quickstart-developers.md, docs/user-guide.md, README.md, skills/polyforge/verbs/help.md, skills/polyforge/verbs/init.md, internal/polyforge/cli/doctor_display.go, .polyforge/verify-scope.conf

package test

// w91_newcomer_docs_test.go — the newcomer mainline documentation: one
// English page that walks a reader from nothing to a workspace bound to an
// AIHub project and explains work items, with every other entry pointing at it and the other install paths
// labelled for who they serve. Written for polyforge#166 (epic #91, unit
// 91-docs), whose mainline was the single-container workstation image;
// rewritten for polyforge#293, which retired that image from the mainline
// (the image left the repository in v0.3.0) and replaced it with the v0.3
// path: install the Mac app → the local host starts with its built-in
// AIHub → optionally add a Linux remote host through the app's wizard →
// bind a workspace to an AIHub project (one-click create) → what a work
// item is and where it is created → optional extras. The page carries no
// delivery placeholder (the release ships real URLs) and has a Chinese
// counterpart, docs/zh/getting-started.md, kept in step with it. Owner
// decision 2026-12-03 (polyforge#293 follow-up): the page only explains —
// its work-item step names where a work item is created and what running
// one needs, and links the user guide and the commands reference, never
// walking the reader through filing and running one in the terminal.
//
// Assertions are on the ticket's pinned facts — the teaching order, the
// platform range, the install line, the execution boundaries, the entry
// pointers and the mode labels — never on wording; the prose-level halves
// (the reader path, the "only one mainline" discipline, the honesty of the
// unverified platforms) are judged by review against the same ticket.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestW91' -count=1 -v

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
// the home page publish it (polyforge#293).
const w91InstallLine = "curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh"

// w91HomePage is the product's home page, where the app and the Android
// app are offered for download.
const w91HomePage = "https://polyforge.silgrid.ai"

// TestW91NewcomerMainline: the mainline page exists, is English, and teaches
// the v0.3 newcomer path in the order a reader takes it — install the Mac
// app, the local host and its built-in AIHub, an optional Linux remote
// host, a workspace bound to an AIHub project, work items explained, the
// optional extras — carrying the published install line and home page,
// linking the surface that owns each mechanism rather than restating it,
// and naming whether a command runs on the Mac or in the host's terminal.
func TestW91NewcomerMainline(t *testing.T) {
	body := w91Read(t, "docs/getting-started.md")
	if len(body) < 1500 {
		t.Fatalf("docs/getting-started.md is the newcomer mainline and must be a real page, not a stub (%d bytes)", len(body))
	}
	nonASCII, total := 0, 0
	for _, r := range body {
		total++
		if r > 0x7f {
			nonASCII++
		}
	}
	if nonASCII*4 > total {
		t.Fatalf("the mainline page is English (its Chinese version is its own page); %d of %d runes are non-ASCII", nonASCII, total)
	}
	heads := w91Headings(body)
	at := -1
	for _, step := range []struct{ what, re string }{
		{"installing the Mac app", `(?i)\binstall\b.*\bmac\s+app\b`},
		{"the local host and its built-in AIHub", `(?i)\blocal\s+host\b.*\bbuilt-in\s+aihub\b`},
		{"the optional Linux remote host", `(?i)\boptional\b.*\bremote\s+host\b`},
		{"binding a workspace to an AIHub project", `(?i)\bworkspace\b.*\baihub\s+project\b`},
		{"work items", `(?i)\bwork\s+items?\b`},
		{"the optional extras", `(?i)\boptional\s+extras\b`},
	} {
		found := -1
		for i := at + 1; i < len(heads); i++ {
			if regexp.MustCompile(step.re).MatchString(heads[i]) {
				found = i
				break
			}
		}
		if found < 0 {
			t.Fatalf("the mainline teaches the v0.3 path in order — install the Mac app, the local host and its built-in AIHub, an optional remote host, a workspace bound to an AIHub project, work items explained, optional extras — but no '## ' heading after %d teaches %s:\n%s", at, step.what, strings.Join(heads, "\n"))
		}
		at = found
	}
	norm := w91Norm(body)
	for _, want := range []string{w91InstallLine, w91HomePage} {
		if !strings.Contains(norm, want) {
			t.Fatalf("the mainline carries the published install path — it never names %q", want)
		}
	}
	for _, want := range []string{
		"user-guide.md",
		"reference/commands.md",
		"concepts.md",
		"install.md",
		"zh/getting-started.md",
	} {
		if !strings.Contains(norm, want) {
			t.Fatalf("the mainline links the surface that owns each mechanism, never restating it — it never links %s", want)
		}
	}
	// A command's execution boundary is named: the install line runs on the
	// Mac, every pf command in the host's terminal.
	if !regexp.MustCompile(`(?i)\bon your Mac\b`).MatchString(norm) || !regexp.MustCompile(`(?i)\bin the host's terminal\b`).MatchString(norm) {
		t.Fatalf("the mainline says whether each command runs on the Mac or in the host's terminal — it never names both boundaries")
	}
	// The retired single-container steps are gone (polyforge#293): no image
	// pull, no compose, no image variable, no first boot of the image.
	for _, stale := range []string{`(?i)docker\s+pull`, `(?i)docker\s+compose`, `WORKSTATION_IMAGE`, `PI_WEB_PASSWORD`, `(?i)first\s+boot`, `seccomp`} {
		if m := regexp.MustCompile(stale).FindString(norm); m != "" {
			t.Fatalf("the mainline no longer teaches the retired single-container workstation image — it still says %q", m)
		}
	}
}

// TestW91SupportedPlatforms: the platform range is stated honestly — the Mac
// app is verified on Apple silicon (arm64), a remote host is Linux amd64
// with Docker and Compose v2, Windows is not verified and not promised, the
// hosts' install page and the record of the removed native macOS path are
// linked (dev.29, polyforge#286, removed the host-installed pf), and the
// retired v0.2.x image is named as retired.
func TestW91SupportedPlatforms(t *testing.T) {
	body := w91Read(t, "docs/getting-started.md")
	norm := w91Norm(w91Section(t, body, "platform"))
	for _, want := range []struct{ what, re string }{
		{"the Mac app's verified platform, Apple silicon", `(?i)\bapple\s+silicon\b`},
		{"the Mac app's architecture, arm64", `(?i)\barm64\b`},
		{"the word verified", `(?i)\bverified\b`},
		{"the remote host's platform, Linux amd64", `(?i)\blinux\s+amd64\b`},
		{"the remote host's Docker with Compose v2", `(?i)\bdocker\b.*\bcompose\s+v2\b`},
		{"Windows", `(?i)\bwindows\b`},
		{"Windows not verified", `(?i)\bwindows\s+is\s+not\s+verified\b`},
		{"the retired v0.2.x image", `(?i)\bv0\.2\.x\b.*\bretired\b`},
	} {
		if !regexp.MustCompile(want.re).MatchString(norm) {
			t.Fatalf("the platform section must name %s:\n%s", want.what, norm)
		}
	}
	if regexp.MustCompile(`(?i)windows\s+(?:is|are)\s+supported|supports?\s+windows`).MatchString(norm) {
		t.Fatalf("the platform section must make no Windows support promise:\n%s", norm)
	}
	for _, link := range []string{"install.md", "quickstart-macos.md"} {
		if !strings.Contains(norm, link) {
			t.Fatalf("the platform section links the hosts' install page and the removed macOS path's record — it never links %s:\n%s", link, norm)
		}
	}
}

// TestW91BuiltinAihubAndBinding: the local-host step says the built-in
// AIHub is on by default on the Mac, where it is stopped and started, and
// that a stop keeps the data; the workspace step teaches the one-click
// create-and-bind that makes the reader the project's maintainer.
func TestW91BuiltinAihubAndBinding(t *testing.T) {
	body := w91Read(t, "docs/getting-started.md")
	local := w91Norm(w91Section(t, body, "local host"))
	for _, want := range []struct{ what, re string }{
		{"the built-in AIHub on by default on the Mac", `(?i)\bon by default on the Mac\b`},
		{"its settings page", `(?i)settings › polyforge › aihub`},
		{"the stop", `(?i)\bstops?\b`},
		{"a stop keeps the data", `(?i)\bkeeps the data\b`},
		{"the first-use prompt", `(?i)\bfirst-use prompt\b`},
	} {
		if !regexp.MustCompile(want.re).MatchString(local) {
			t.Fatalf("the local-host section must carry %s:\n%s", want.what, local)
		}
	}
	bind := w91Norm(w91Section(t, body, "workspace"))
	for _, want := range []struct{ what, re string }{
		{"the workspaces settings page", `(?i)settings › polyforge › workspaces`},
		{"the one-click create-and-bind", `(?i)\bone-click\b.*\bcreate project\b.*\band bind\b`},
		{"the reader becoming the maintainer", `(?i)\bmaintainer\b`},
	} {
		if !regexp.MustCompile(want.re).MatchString(bind) {
			t.Fatalf("the workspace section must carry %s:\n%s", want.what, bind)
		}
	}
}

// TestW91WorkItemsExplained: the work-item step explains and links, it
// does not walk (owner decision 2026-12-03, polyforge#293 follow-up). It
// says what a work item is (a ticket in an AIHub project whose lane runs
// on the host), where the app creates one (Work items › New work item),
// and what execution needs — a project with registered repositories and a
// submit — and links the user guide and the commands reference for the
// rest. No step of the page is a terminal step: the page carries no pf
// command span at all (pf projects patch, pf submit, pf file analysis
// confirm, pf watch, pf answer were the walk-through the decision removed).
func TestW91WorkItemsExplained(t *testing.T) {
	body := w91Read(t, "docs/getting-started.md")
	sec := w91Norm(w91Section(t, body, "work items"))
	for _, want := range []struct{ what, re string }{
		{"what a work item is", `(?i)\bwork item\b.*\bticket\b.*\baihub project\b`},
		{"its lane running on the host", `(?i)\blane\b.*\bon the host\b`},
		{"where the app creates one", `(?i)\*\*work items\*\*.*\*\*new work item\*\*`},
		{"that execution needs registered repositories", `(?i)\brepositories are registered\b`},
		{"that execution needs a submit", `(?i)\bsubmitted\b`},
		{"that filing alone runs nothing", `(?i)\bfiling alone runs nothing\b`},
		{"the user guide link", `\]\(user-guide\.md(?:#[^)]*)?\)`},
		{"the commands reference link", `\]\(reference/commands\.md\)`},
	} {
		if !regexp.MustCompile(want.re).MatchString(sec) {
			t.Fatalf("the work-item section explains and links — it must carry %s:\n%s", want.what, sec)
		}
	}
	if spans := w91PfSpans(body); len(spans) > 0 {
		t.Fatalf("the mainline only explains — it walks no terminal step, so it carries no pf command (the user guide and commands reference teach them): %q", spans)
	}
	for _, stale := range []string{`(?i)\bpf\s+submit\b`, `(?i)\bpf\s+projects\s+patch\b`, `(?i)\bpf\s+file\s+analysis\s+confirm\b`, `(?i)\bpf\s+watch\b`, `(?i)\bpf\s+answer\b`} {
		if m := regexp.MustCompile(stale).FindString(w91Norm(body)); m != "" {
			t.Fatalf("the mainline no longer walks a work item through the terminal — it still says %q", m)
		}
	}
}

// TestW91NoDeliveryPlaceholders: polyforge#166 carried `<PF_...>`
// placeholders and a registry until a release published the image; the
// v0.3 mainline names the real install line and home page, so the page
// carries no placeholder token and no registry section.
func TestW91NoDeliveryPlaceholders(t *testing.T) {
	body := w91Read(t, "docs/getting-started.md")
	if m := regexp.MustCompile(`<PF_[A-Z_]+>`).FindString(body); m != "" {
		t.Fatalf("the mainline names the published install line, never a delivery placeholder — it still carries %s", m)
	}
	for _, h := range w91Headings(body) {
		if regexp.MustCompile(`(?i)placeholder`).MatchString(h) {
			t.Fatalf("the mainline keeps no placeholder registry section — found heading %q", h)
		}
	}
}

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

// TestW91ChineseCounterpart: docs/zh/getting-started.md is the mainline's
// Chinese version (polyforge#293 "中文版同步"): it links back to the
// English page, has the same '## ' sections, carries the same install line
// and exactly the same pf commands, uses the product names, and every
// relative link it carries resolves.
func TestW91ChineseCounterpart(t *testing.T) {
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

// TestW91EntryPointersAndModes: every entry points at the mainline — the
// README's Try it and Documentation list, docs/zh.md's routing table, the
// two host pages labelled as the host installation, the developer page
// labelled as the from-source path, and the user guide's opening — and every
// relative link resolves to the real page.
func TestW91EntryPointersAndModes(t *testing.T) {
	readme := w91Read(t, "README.md")
	try := w91Section(t, readme, "try")
	norm := w91Norm(try)
	if !strings.Contains(norm, "docs/getting-started.md") {
		t.Fatalf("README's Try it section must point at the mainline page (docs/getting-started.md):\n%s", norm)
	}
	// The from-zero tutorial moved to the mainline page; the README no longer
	// restates it.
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
		{"docs/quickstart-macos.md", "Host installation"},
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
		{"docs/quickstart-macos.md", "getting-started.md"},
		{"docs/quickstart-developers.md", "getting-started.md"},
		{"docs/user-guide.md", "getting-started.md"},
	} {
		dir := filepath.Dir(filepath.Join(w91Root(t), c.rel))
		if _, err := os.Stat(filepath.Join(dir, c.target)); err != nil {
			t.Fatalf("%s's link %q must resolve to a real page: %v", c.rel, c.target, err)
		}
	}
}

// TestW91UserGuideStart: the user guide starts where the new reader starts —
// its opening paragraph names the Mac app and links the mainline
// (polyforge#293; it named the workstation image before) — while the
// Install section is labelled as the host installation for a machine
// joining an existing team (polyforge#166 Q6).
func TestW91UserGuideStart(t *testing.T) {
	body := w91Read(t, "docs/user-guide.md")
	open := w91Norm(w91BeforeFirstH2(body))
	if !strings.Contains(open, "getting-started.md") {
		t.Fatalf("the user guide's opening paragraph must link the Mac app mainline (getting-started.md):\n%s", open)
	}
	if !regexp.MustCompile(`(?i)\bmac\s+app\b`).MatchString(open) {
		t.Fatalf("the user guide's opening names the Mac app as the newcomer's entry:\n%s", open)
	}
	if regexp.MustCompile(`tools/install\.sh|curl\s+-`).MatchString(open) {
		t.Fatalf("the guide's opening must not be an install one-liner — the host one stays under the host installation section, the app's on the mainline page:\n%s", open)
	}
	install := w91Norm(w91Section(t, body, "install"))
	if !regexp.MustCompile(`(?i)\bhost\b`).MatchString(install) {
		t.Fatalf("the Install section must say it is the host-installed path (a machine joining an existing team):\n%s", install)
	}
	if !strings.Contains(install, "getting-started.md") {
		t.Fatalf("the Install section must point the Mac app newcomer at the mainline page:\n%s", install)
	}
}

// TestW91SkillAndDoctorPointers: the routing skill's help and init fragments
// point a newcomer at the mainline page (the CLI's `pf help` stays, Q3).
// The doctor's pi-package hint (Q2) is behaviour, not a source string: the
// cli package's TestPiPackageCheckNamesBothModes drives the check and
// asserts its Detail names both install modes, so this test does not grep
// the implementation.
func TestW91SkillAndDoctorPointers(t *testing.T) {
	for _, rel := range []string{"skills/polyforge/verbs/help.md", "skills/polyforge/verbs/init.md"} {
		body := w91Norm(w91Read(t, rel))
		if !strings.Contains(body, "docs/getting-started.md") {
			t.Fatalf("%s must point a newcomer at the mainline page (docs/getting-started.md)", rel)
		}
	}
	// Q3: the CLI's pf help is untouched, so the skill's help fragment keeps
	// naming the daily-use guide (the discovery chain chat → skill → help →
	// guide).
	if !strings.Contains(w91Norm(w91Read(t, "skills/polyforge/verbs/help.md")), "docs/user-guide.md") {
		t.Fatalf("the skill help fragment must keep the daily-use guide pointer (docs/user-guide.md); Q3 leaves the CLI pf help unchanged")
	}
}

// TestW91WebWorkbenchMode: the README's Web workbench section says Pi Web
// ships with the GitHub Release and is installed by the installer's
// --with-pi-web; it must also name the workstation image as the other path
// that carries Pi Web, so a newcomer on the image does not read the host
// installer's step as theirs (polyforge#166 计划审补充 3: the README
// Web-workbench paragraph gains the host/image distinction).
func TestW91WebWorkbenchMode(t *testing.T) {
	sec := w91Norm(w91Section(t, w91Read(t, "README.md"), "web workbench"))
	if !regexp.MustCompile(`(?i)workstation image`).MatchString(sec) {
		t.Fatalf("README's Web workbench section must name the workstation image as the path that carries Pi Web (the installer's --with-pi-web is the host path):\n%s", sec)
	}
	if !regexp.MustCompile(`(?i)\bhost\b`).MatchString(sec) {
		t.Fatalf("README's Web workbench section must label --with-pi-web as the host path:\n%s", sec)
	}
}
