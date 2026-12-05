package test

// w254_docs_set_acceptance_test.go — polyforge#254 e2e acceptance
// scenarios for the AI-first documentation set (artifacts/spec.md,
// "## Requirements" / "## Acceptance criteria"): the README becomes a
// landing page; the moved content lives under docs/ (concepts, install,
// both Quickstarts, extending, bundles, architecture, reference/,
// contributing); upgrade.md stays byte-identical and is only routed to;
// the unattended-mode documentation states the behavior the code
// actually has; and the in-tree pointers (cli.go strings, skill verbs,
// the lanes' README.md narratives, the design reference) follow the moves.
// Authored against the spec alone, BEFORE the pages exist: every
// assertion below is red on the pre-implementation tree (the pages are
// absent, README still carries the moved sections, the pointers still
// name README) and turns green only on the delivered doc set.
//
// Assertions are on spec-pinned tokens and shapes — never on wording;
// the prose-level halves of the criteria (the code-diff boundary,
// corrections-with-evidence beyond the delivery note, intactness beyond
// the pinned content markers, the once-and-linked glossary discipline)
// are judged by review against the same spec
// (artifacts/e2e-scenarios.md). The docs-only nature of this work item
// shows in the scenario shape: the project's real interfaces here are
// the doc files themselves and the `pf help` surface that points into
// them — no daemon, no aihub, no harness is spawned. Two guarantees
// live in their packages instead (polyforge#255, one fact one place):
// the sixteen glossary terms in internal/polyforge/cli
// (TestDocsConceptsCarriesSixteenTerms) and the bundle chapter's worked
// example through the real loader in internal/polyforge/driver
// (TestDocsBundleExampleLoadsThroughTheDaemonPath).

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// w254Pages is the new/moved doc set (the spec's destinations; the page
// names are the plan's choice, pinned here so the acceptance bar is
// concrete). README.md is the landing page they hang off.
var w254Pages = []string{
	"docs/concepts.md",
	"docs/install.md",
	"docs/quickstart-developers.md",
	"docs/quickstart-macos.md",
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
	"docs/workstation.md",
}

// w254PureEnglishPages are the pages of the set that are pure English
// by design: operator-facing pages that quote none of the zh workflow
// vocabulary (the reference pages legitimately carry it — 「过目通过」,
// `## 分析` — and stay under the 25% bar above). For these the bar is
// total: no CJK codepoint anywhere (polyforge#163, Q3 A: #176's Chinese
// passages passed the 25% ratio at 1.2%, so the ratio alone never
// catches a stray insert).
var w254PureEnglishPages = []string{
	"docs/workstation.md",
	"docs/getting-started.md",
}

// w254CJKRe matches any CJK codepoint: the CJK blocks (radicals
// through Yi, the CJK punctuation 「」、。 among them), the
// compatibility ideographs and the fullwidth/halfwidth forms (the
// passages #176 left used （） ，；：). An em dash (U+2014) is not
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
// still matches; test/w218_readme_docs_test.go's convention).
func w254Norm(body string) string {
	return regexp.MustCompile(`\s+`).ReplaceAllString(body, " ")
}

// w254HeadingRe matches one Markdown heading line (any level); the
// prefix is the heading's '##…' text.
var w254HeadingRe = regexp.MustCompile(`^(#{1,6})\s+(.*)$`)

// w254Section scans the doc set for the first heading (any level) whose
// text matches headingRe and answers that section's body — from the
// heading line to the next heading of the same or a higher level — plus
// the page it lives on. The spec leaves the section's page to plan;
// wherever it lives, the doc set must carry it. A missing page is
// skipped (soft): the scan's failure mode is "no such section anywhere
// in the doc set", not "one page absent" (the page-existence scenarios
// carry that assertion).
func w254Section(t *testing.T, pages []string, headingRe *regexp.Regexp, what string) (string, string) {
	t.Helper()
	for _, p := range pages {
		raw, err := os.ReadFile(filepath.Join(w254Root(t), p))
		if err != nil {
			continue // a missing page is not this scan's failure mode
		}
		lines := strings.Split(string(raw), "\n")
		for i, line := range lines {
			m := w254HeadingRe.FindStringSubmatch(line)
			if m == nil || !headingRe.MatchString(m[2]) {
				continue
			}
			level := len(m[1])
			var body []string
			for _, next := range lines[i+1:] {
				if h := w254HeadingRe.FindStringSubmatch(next); h != nil && len(h[1]) <= level {
					break
				}
				body = append(body, next)
			}
			return p, strings.Join(body, "\n")
		}
	}
	t.Fatalf("polyforge#254: the doc set must carry %s — no heading of any new doc page matches it: the section is the deliverable, not a presentation choice", what)
	return "", ""
}

// w254UnattendedHeadingRe matches the unattended-mode section's heading.
var w254UnattendedHeadingRe = regexp.MustCompile(`(?i)unattended`)

// w254UnattendedSection answers the unattended-mode section (the spec:
// no question asked + the merge rule ⇒ auto-merge in the delivery lanes —
// develop and micro since the four older ones were removed; the
// "never unattended" list as settled docs-only policy) — wherever in the
// new doc set it lives.
func w254UnattendedSection(t *testing.T) (string, string) {
	t.Helper()
	return w254Section(t, w254Pages, w254UnattendedHeadingRe, "the unattended-mode section (when a work item merges with no human in the loop, and the owner-confirmed never-unattended list)")
}

// TestW254ReadmeLandingPage: the README is a landing page — every moved
// section's heading is gone (the content lives under docs/, README
// keeps a pointer block, and no heading is kept merely to preserve an
// old anchor), and the landing page points at the whole doc set.
func TestW254ReadmeLandingPage(t *testing.T) {
	body := w254Read(t, "README.md")
	var leftover []string
	for _, h := range []string{
		"Platform support", "Install", "Quickstart", "Architecture",
		"Build & test", "`pf` commands", "`pf daemon` flags", "Extending",
		"`pf recall`", "Contributing & filing work items",
	} {
		if regexp.MustCompile(`(?m)^##\s+` + regexp.QuoteMeta(h)).MatchString(body) {
			leftover = append(leftover, h)
		}
	}
	if len(leftover) > 0 {
		t.Fatalf("README.md is a landing page: the moved sections live under docs/ and README keeps pointers, not the sections — but the '##' headings of %s are still there (no heading may be kept merely to preserve an old anchor)", strings.Join(leftover, ", "))
	}
	norm := w254Norm(body)
	var missing []string
	for _, p := range []string{
		"docs/concepts.md", "docs/install.md", "docs/quickstart-developers.md",
		"docs/quickstart-macos.md", "docs/extending.md", "docs/bundles.md",
		"docs/architecture.md", "docs/reference", "docs/contributing.md",
		"docs/upgrade.md", "docs/user-guide.md",
	} {
		if !strings.Contains(norm, p) {
			missing = append(missing, p)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("README.md is a landing page: its pointer block must reach the whole doc set — it never links %s", strings.Join(missing, ", "))
	}
	// no placeholder heading: a heading kept only to preserve an old
	// anchor carries no content under it.
	lines := strings.Split(body, "\n")
	for i, line := range lines {
		m := w254HeadingRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		level := len(m[1])
		empty := true
		for _, next := range lines[i+1:] {
			if h := w254HeadingRe.FindStringSubmatch(next); h != nil && len(h[1]) <= level {
				break
			}
			if strings.TrimSpace(next) != "" {
				empty = false
				break
			}
		}
		if empty {
			t.Fatalf("README.md keeps a placeholder heading (%q) — a heading with no content under it exists only to preserve an old anchor; the moved content's links point at its new home", m[2])
		}
	}
}

// w254Sentences answers the section's statements: each bullet or
// paragraph, emphasis markers dropped and whitespace normalized, split
// into sentences — the unit a framing must hold within, so a doc that
// names the right tokens in the wrong framing (e.g. "feature-full
// merges unattended") does not pass.
func w254Sentences(sec string) []string {
	var units []string
	var cur []string
	flush := func() {
		if len(cur) > 0 {
			units = append(units, strings.Join(cur, " "))
			cur = nil
		}
	}
	for _, l := range strings.Split(sec, "\n") {
		l = strings.TrimSpace(l)
		switch {
		case l == "":
			flush()
			continue
		case strings.HasPrefix(l, "- "), w254HeadingRe.MatchString(l):
			flush()
		}
		cur = append(cur, l)
	}
	flush()
	end := regexp.MustCompile(`[.!?]\s+`)
	var out []string
	for _, u := range units {
		u = w254Norm(strings.ReplaceAll(u, "**", ""))
		out = append(out, end.Split(u, -1)...)
	}
	return out
}

// w254Framed reports whether one sentence of sentences matches every
// one of res (and, when not is non-nil, does not match not).
func w254Framed(sentences []string, not *regexp.Regexp, res ...string) bool {
	for _, s := range sentences {
		if not != nil && not.MatchString(s) {
			continue
		}
		all := true
		for _, re := range res {
			if !regexp.MustCompile(re).MatchString(s) {
				all = false
				break
			}
		}
		if all {
			return true
		}
	}
	return false
}

// TestW254UnattendedModeActualBehavior: the unattended-mode section
// states the behavior the code actually has — when no question is asked
// and the merge rule holds, the work item merges unattended in the develop
// and micro lanes (the four lanes it named before were removed),
// unattended merging is every delivery lane's default and
// only a human stop that fires keeps a human in the loop; and micro has no
// declared checkpoint, but any step may still ask a human (pf ask), and fix
// asks the owner to re-file an out-of-bounds change. Each framing
// must hold within one sentence, not as tokens scattered over the section.
func TestW254UnattendedModeActualBehavior(t *testing.T) {
	page, sec := w254UnattendedSection(t)
	sentences := w254Sentences(sec)
	negated := regexp.MustCompile(`(?i)\b(never|not|no\s+longer)\b`)
	var missing []string
	for _, c := range []struct {
		what string
		not  *regexp.Regexp
		res  []string
	}{
		{"no question asked + the merge rule holding ⇒ the work item merges unattended", nil,
			[]string{`(?i)no\s+question`, `(?i)merge\s+rule`, `(?i)\bmerges?\s+unattended\b`}},
		{"the develop and micro lanes merging unattended", negated,
			[]string{`(?i)\bdevelop\b`, `(?i)\bmicro\b`, `(?i)\bmerges?\s+unattended\b`}},
		{"unattended merging as every delivery lane's default, only a human stop keeping a human in the loop", nil,
			[]string{`(?i)\bevery\s+delivery\s+lane\b`, `(?i)\bdefault\b`, `(?i)\bhuman\s+stop\b`}},
		{"micro having no declared checkpoint, while any step may still ask a human", nil,
			[]string{`(?i)\bmicro\b`, `(?i)\bno\s+declared\s+checkpoint\b`, `(?i)\bany\s+step\s+may\s+still\s+ask\b`}},
		// workflow contract 2 (change 10): micro's steps ask the owner
		// themselves — no resolved-conflict-review; out of bounds is fix's
		// question (workflow contract 4: the ask is `pf step ask`)
		{"the sync agent asking the owner (pf step ask) when unsure of a conflict resolution", nil,
			[]string{`(?i)\bsync\b`, "`pf step ask`", `(?i)\bconflict\s+resolution\b`}},
		{"fix asking the owner to re-file an out-of-bounds change on develop and cancelling on the owner's word", nil,
			[]string{`(?i)\bfix\b`, `(?i)\bre-file\b`, `(?i)\bdevelop\b`, `(?i)\bcancels?\b`}},
	} {
		if !w254Framed(sentences, c.not, c.res...) {
			missing = append(missing, c.what)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("%s's unattended-mode section must state the behavior the code actually has, each framing within one sentence — no question + the merge rule ⇒ auto-merge in develop and micro, every delivery lane's default unless a human stop fires; micro declares no checkpoint, but any step may still ask — no sentence states: %s", page, strings.Join(missing, "; "))
	}
}

// TestW254NeverUnattendedSettledPolicy: the unattended-mode section
// presents the owner-confirmed "never unattended" list (release/deploy,
// schema or data migration, credentials and permission surface,
// removing features or weakening guarantees, security-related changes,
// large cross-repo changes) as settled docs-only policy the code does
// not enforce — stated within one sentence — and avoiding unattended
// merges as the filer putting the work item on develop with
// `confirm_plan: true` (the feature-full bundle it named before was
// removed), never as a draft awaiting confirmation.
func TestW254NeverUnattendedSettledPolicy(t *testing.T) {
	page, sec := w254UnattendedSection(t)
	norm := w254Norm(sec)
	var missing []string
	for _, c := range []struct{ what, re string }{
		{"release/deploy", `(?i)\brelease\b`},
		{"schema or data migration", `(?i)(\bschema\b|\bmigration\b)`},
		{"credentials and permission surface", `(?i)\bcredential`},
		{"removing features or weakening guarantees", `(?i)(\bremov|\bweaken)`},
		{"security-related changes", `(?i)\bsecur`},
		{"large cross-repo changes", `(?i)\bcross-?repo\b`},
	} {
		if !regexp.MustCompile(c.re).MatchString(norm) {
			missing = append(missing, c.what)
		}
	}
	sentences := w254Sentences(sec)
	if !w254Framed(sentences, nil, `(?i)\bsettled\b`, `(?i)\bpolicy\b`, `(?i)\b(does\s+not|doesn't|never)\s+enforce`) {
		missing = append(missing, "the list as settled policy the code does not enforce, within one sentence")
	}
	if !w254Framed(sentences, nil, `(?i)\bavoid\b`, `(?i)\bunattended\s+merge`, `(?i)\bdevelop\b`, "`confirm_plan: true`") {
		missing = append(missing, "filing on develop with `confirm_plan: true` as the way to avoid an unattended merge, within one sentence")
	}
	if len(missing) > 0 {
		t.Fatalf("%s's unattended-mode section must present the owner-confirmed never-unattended list as settled docs-only policy the code does not enforce (avoiding unattended merges is filing on develop with `confirm_plan: true`) — it never covers: %s", page, strings.Join(missing, "; "))
	}
}

// TestW254ArchitectureOverview: the design docs gain a reader-facing
// architecture overview entry page: it lists the live design docs in a
// recommended reading order and marks archive/ as history, not
// authority.
func TestW254ArchitectureOverview(t *testing.T) {
	norm := w254Norm(w254Page(t, "docs/architecture.md"))
	if !regexp.MustCompile(`(?i)reading\s+order`).MatchString(norm) {
		t.Fatalf("docs/architecture.md is the design docs' entry page and must list the live docs in a recommended reading order; no reading order exists")
	}
	var missing []string
	for _, doc := range []string{
		"01-workflow-skills.md", "06-memory-search.md",
		"08-capsule-base-migration.md", "reference.md",
		"v0-lessons-ledger.md", "v2-converge.md", "wi-kind-contract.md",
	} {
		if !strings.Contains(norm, doc) {
			missing = append(missing, doc)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/architecture.md must list every live design doc in its reading order — it never names: %s", strings.Join(missing, ", "))
	}
	if !regexp.MustCompile(`(?i)archive\b.{0,400}?\b(history|authorit)`).MatchString(norm) {
		t.Fatalf("docs/architecture.md must mark docs/design/polyforge-vnext/archive/ as history, not authority — no archive mention pairs with history/authority within a sentence")
	}
}

// TestW254QuickstartsMovedIntact: both Quickstart pages live under docs/
// and README keeps pointers to both — the developer from-source run (its
// pinned markers are the survival evidence, the full intactness is
// review's diff judgment), and the macOS page, which since dev.29
// (polyforge#286: the native macOS pf and the host-installed pf removed)
// records the removed single-machine path and routes a Mac user to the
// Mac app.
func TestW254QuickstartsMovedIntact(t *testing.T) {
	dev := w254Norm(w254Page(t, "docs/quickstart-developers.md"))
	var missing []string
	for _, marker := range []string{
		"go build -o bin/aihub ./cmd/aihub",
		"bin/aihub --data-dir",
		"bootstrap-admin.key",
		"/tmp/pf-quickstart",
	} {
		if !strings.Contains(dev, marker) {
			missing = append(missing, marker)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/quickstart-developers.md is the moved developer from-zero smoke Quickstart — no content may be deleted in the move — but it never carries: %s", strings.Join(missing, ", "))
	}
	mac := w254Norm(w254Page(t, "docs/quickstart-macos.md"))
	missing = nil
	for _, marker := range []string{
		"Host installation (macOS)",
		"removed the native macOS `pf` and every host-installed `pf`",
		"](getting-started.md)",
		"linux/arm64 container",
	} {
		if !strings.Contains(mac, marker) {
			missing = append(missing, marker)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/quickstart-macos.md records the removed native macOS path and routes a Mac user to the Mac app — but it never carries: %s", strings.Join(missing, ", "))
	}
	readme := w254Norm(w254Read(t, "README.md"))
	for _, p := range []string{"docs/quickstart-developers.md", "docs/quickstart-macos.md"} {
		if !strings.Contains(readme, p) {
			t.Fatalf("README.md keeps pointers to both moved Quickstarts — it never links %s", p)
		}
	}
}

// TestW254UpgradeByteIdentical: docs/upgrade.md — per-version upgrade
// records, append-only history — stays byte-identical: the sha256 of the
// file is pinned here, and the list between the two marker lines below
// names what the pinned bytes carry, one line per appended section, and
// nothing else. The file starts at the first public release, v0.2.0: it was
// replaced once, by owner ruling, when the public line began, and has been
// append-only from that section on. Each append to docs/upgrade.md adds one line at the end of
// the list and moves the pin, in the same commit (the append-only rule,
// spec R14: docs change with the code, and the pin with the
// docs); the daemon's mechanical merge (develop's sync and merge steps)
// unions two lines appended at once (.polyforge/integrate.conf, list=).
// upgrade-sections:begin
// - the first public release's section (v0.2.0, workflow contract 1; the move from v0.1.x: drain, the aihub read-cursor split SQL, the installer and Pi Web, the per-Cell data dir migration, pf config migrate and stale per-step keys, the removed lanes and the user-lane rewrite)
// - the v0.2.1 section (the project deactivation status column; the SQL a v0.2.0 database needs, applied by the deploy's own switch window)
// - the second v0.2.1 section (the pre-submit analysis check: queued develop and micro tickets need `## 分析` or a dated 免分析 before `pf submit` or the auto-claim takes them; corrects the one above — the projects.status migration has no startup check, requests touching the missing column fail with SQLite errors)
// - the v0.2.1 section appended with the scope engine's Python rewrite (every host-run engine needs python3, and the light e2e prefix and the replay's not-runnable text become the repository's e2e_start_prefix= and not_runnable_rule= conf keys)
// - the v0.2.1 section appended with the integrate full gate running every command (the full-gate step's gate and --triage lines pass --keep-going, so one red batch records every failing command; gate.py's default and the develop and micro lanes' verification are unchanged)
// - the v0.2.1 section appended with units already red before the change (facts.py build --replay understands pre_existing_red: true in units.json: no test_commit, the red evidence is a replay on the tree of the change's base, and a run green there fails the unit — review classes that test_weakened)
// - the v0.2.1 section appended with pf step ask answering -h/--help itself (the flag-less ask used to post the literal "--help" to the owner as the question; -h/--help now print ask's usage locally with exit 0 and no call, a first word starting with "-" is refused before any call — the lone "-" stdin marker excepted — and the audit of the other step sub-actions found no second case)
// - the v0.2.1 section appended with the gate falling back to the lane's scope engine (a repo without its own verify-scope or tools/gate-id is gated by the lane's copies and can carry only the conf and the Dockerfile, the sources recorded in the result and the green tag, the fallback's plan naming <engine>)
// - the v0.2.1 section appended with the develop merge done by a person (steps.<project>.merge.by: human; the merge step asks the owner over the PRs, merge.py takes the person's GitHub landing by the patch-id fingerprint with exit 3 while it is not landed, and the landing record's merge_commits name each landed commit with its merge flag so revert.py rolls a squash or a rebase landing back)
// - the v0.2.2 section appended with the deploy configuration following the work item's Cell (every step process carries PF_CELL, PF_CELL_SERVER and PF_DEPLOY_ENV; deploy.sh reads the file PF_DEPLOY_ENV names, refusing when it is missing, and checks the deploy target against the Cell's server before any network work; a named Cell's operator creates its deploy-<profile>.env after upgrading, a manual run keeps the old behavior)
// - the v0.2.1 section appended with the task concurrency bound as a Host key (max_concurrent_tasks, default 2, live on reload; one-off tasks take no max_concurrent_jobs slot any more, and a spawn without budget flags gets 40m / 1000000 — the token default is the ceiling)
// - the v0.2.1 section appended with a bundle-bound ticket as a parent (PARENT_NOT_REGISTRY and HAS_CHILDREN_NO_BUNDLE are gone; a bound parent waits for its children to merge, via "child" in waiting_for, pf file edit <child> --parent "" detaches, PARENT_BUNDLE_FROZEN; deploy aihub before pf, and a rollback to the old aihub loses the wait)
// - the v0.2.3 section appended with the corrections to the v0.2.2 upgrade notes (five headings above say v0.2.1 but shipped with v0.2.2 — the pf step ask, gate fallback, human merge, task concurrency and bundle-parent sections; and the v0.2.2 pf/daemon writes that carry expected_updated_at need the new aihub first, the v0.2.1 server rejects the whole PATCH with field … is not patchable, pf file edit still writes)
// - the v0.2.3 section appended with the scratch layout categories (raw/ kept 3 days, tasks/ and sessions/ kept 14 days, one directory per run, no loose top-level file; --prune-scratch only removes a category's stale batches and the flat top-level 14-day rule is gone, entries outside the categories are only ever reported; re-run pf init to create the categories and refresh the notes' layout section — doctor warns an outdated one; a dispatched task is handed PF_SCRATCH_DIR/PF_SCRATCH_RAW_DIR and the same paths in its prompt)
// - the v0.2.3 section appended with the memory writer columns (polyforge#107: writer_kind/writer_details on memories, owner_display_name on every read; upgrade aihub and run deploy/sql/v0.2.3 first or every memory request fails; the backfill marks the pf-step-memory:-keyed rows as step; the rollback is a no-op and never drops the durable columns)
// - the second v0.2.3 section appended with the harness guidance (every step dispatch and task input carries the short output-discipline rule from the one source harness.ConciseRule, the doctor's harness concise guidance row and claude's resolved ~/.claude/CLAUDE.md-else-AGENTS.md target, and tools/install.sh auto-runs pf doctor --fix-harness-prompts once per install)
// - the v0.2.3 section appended with the dependency audit's declared level and the release reusing the gate's audit (audit_prod_level=moderate in .polyforge/verify-scope.conf, the only conf key that reaches the audit gate and tightening only: production dependencies turn the audit red from moderate up via --npm-prod-level, dev stays at high, the gate id hashes the key; the release's default audit is the engine's own audit command, run verbatim after the build and never skipped by a reused green tag; every audited surface prints its fetch time, UTC, and source)
// - the v0.2.3 section appended with the forensics standing rule (polyforge#122: SKILL.md session rule 9's six duties — raw data on disk first, locate then read by range, tool returns bounded at 8 KiB with the truncation stated, no reload with the exit code kept, conclusions and references after filing, the same constraints passed to a task or sub-agent brief; the task drafting list and the build's sub-agent brief rule bind their own directories; no action on upgrade, the skill is wired by reference)
// - the v0.2.3 section appended with the epic lane (a lane's `epic` key over `children_branch` and `resume_reset`: its own work items check the children branch of their own seq out — target-branch.json's `checkout` key, no `target`, so the epic merges into the default branch — the claim's children snapshot `runtime-state/children.json` is immutable while the epic runs, the driver re-checks it before every dispatch and parks a changed set blocked without a question, a changed re-claim writes `runtime-state/epic-resume.json` which lands as one owner-class rewind to the lane-declared resume_reset step charged to no budget, the hub list gained a `parent` filter, and the epic's merge registers ONE landed record with the children attached verbatim)
// - the v0.2.3 section appended with the light tier's selection closing its historical misses (a declared go_harness's directory carries: declarations are consumed into the E2E_RUN name set, malformed fail-closed; the scoped_command=<glob>|<command> conf key maps a changed path to a conditional scoped command, this repository declaring the step scripts' Python unit suite for workflows/_shared/scripts/*; test/w111_light_historical_replay_test.go replays polyforge#87's five historical misses and reds on any quiet regression or ballooning of the selection)
// - the v0.2.3 section appended with the epic split filing procedure and the split metrics (polyforge#118: the file verb's owner-confirmed split — the first sub-ticket filed --parent holds the original out of the ready queue, pf file edit --bundle epic moves it once held, one sub-ticket per decomposition unit filed check-first with split.origin/split.unit attrs so a re-run files no duplicate, the sibling order as --after written at create, the checklist verified before release; concepts/bundles/config follow; tools/review-firstpass --cohort groups an owner-confirmed manifest — unsplit control, split children, the epic apart — and reports the rework share of proxy execution time and the claim->merge proxy with the real endpoint N/A offline; no action on upgrade, the skill is wired by reference and the tool reads exported capsule trees)
// - the v0.2.3 section appended with the integration batch's in-batch repair (the lane's two rewind_only steps, repair and review: a red gate whose every unit is attributed and fixable by tests or documentation hands the batch back charged over the one max_rewinds budget, the fix lands as a PR onto the default branch by the revert step so the green tag lands there; a person-merged project (steps.<project>.merge.by: human, frozen into the claim's step modes) gets none of it, an owner's revert rewinds to revert by name, the batch record gaining fixes; no action on upgrade)
// - the v0.2.4 section appended with the rebuildable build products a doctor switch reclaims at once (polyforge#127: the rebuildable artifacts row reports, --prune-rebuildables removes the directories a repository declares in .polyforge/capsule-gc.conf from the terminal work items' capsule clones without waiting for the 14-day retention, the declaration read from the mapped workspace's .repo clone's committed default branch so the backlog predating it is cleaned too, probe-passing all-ignored directories only with artifacts/, capsule.json, the git dirs, the local commits and the git status never touched, nothing removed while the daemon is down, this repository's own declaration shipping pi-web/.next and pi-web/node_modules; no upgrade action beyond taking the new pf, the default doctor run still writes nothing)
// - the v0.2.4 section appended with the local development channel (polyforge#136: install.sh --dev takes origin's latest green tag, builds v<next patch>-dev.<first-parent count> locally through make dev-build, refuses AIHub-side sets from tools/aihub-paths.conf in prepare, writes nothing to GitHub, stamps the source commit into --json version's commit field and pf doctor's new pf build row, and the formal channel stays refused until the next formal release)
// - the v0.2.4 section appended with the per-clone-path cache volume (polyforge#153: the verification container's cache volume is pf-verify-cache-<repo>-<image hash>-<clone path hash> and the clone mounts at its canonical path, so two clones at different paths never share one volume's path-sensitive cache; the pre-#153 shared shape pf-verify-cache-<repo>-<32 hex> is never read or removed by the new scripts — the upgrade note hands its reclamation to a person — and the new shape accumulates one volume per clone path per image generation, still pruning only the own repo's older generations)
// - the v0.2.4 section appended with the release lane shipping the green integrate batch (release.sh takes --pins and its --help must declare it, an old-convention script is refused PF-RELEASE-PROCEDURE_CONTRACT, no green batch is refused before any version is claimed, and the batch is the test evidence the release runs no gate of its own)
// - the v0.2.4 section appended with the build fast check's flaky re-run and the red-state limit (polyforge#157: fast_checks.py --repo re-runs a located failing unit once and records a pass flaky, an all-flaky command confirmed by its completion proof or one whole re-run; --check-units re-runs only a red pre_existing_red unit while a unit the lane just wrote stays red; a unit's self-reported `timeout` in units.json — a Go duration, invalid or non-positive unusable — bounds its recorded run and its facts replay with a shared 10m default, and a red-state run its own limit kills is an exit-1 evidence problem, no longer not-judged; only a kill by the whole run's deadline stays not judged)
// - the v0.2.4 section appended with the split attrs one shape and the data migration (polyforge#174: file create nests a dotted --attr key as the path it names and the create boundary refuses a flat dotted top-level key CORE-400; deploy/sql/v0.2.4 moves the old flat split.origin/split.unit rows of every project and status inside the window — before-image table split_attrs_before_w174, probe counting the old shape, whole-batch refusal of conflicting nested shapes, the rollback restoring exactly the changed rows — and the pre-deploy review queries plus the post-deploy old-id comparison are the operator's own)
// - the v0.2.4 section appended with the build close's scoped selection (polyforge#164: fast_checks.py --close-scoped plans and runs verification's light selection over the final tree with --reuse evidence, a full-tier fallback or an unmet prerequisite recording incomplete and stopping at the owner; the change analysis's selected records are judged by the one shared validator in facts.py analysis and verify.py --analysis — a stale head, a non-green selection or a command without green evidence red, a sync's merge between the record's head and the verified HEAD tolerated, never under the supplement cap)
// - the v0.2.4 section appended with the development channel's graded AIHub-side preflight (polyforge#188: tools/aihub-interface-paths.conf refuses the interface hits, the total list's remaining AIHub-side hits pass with one WARN naming the formal tag, the green tag and every path, and a missing, empty or unsupported list or an unprintable changed path refuses fail closed — the one-time bypass copy that installed v0.2.4-dev.19 over green/20261120-1 is retired)
// - the v0.2.4 section appended with the build close running review's replay and plan-conformance and the plan mapping the analysis (polyforge#181: before the hand-off the close runs facts.py plan-conformance and facts.py build --replay --isolation host beside carries, a red fixed first and an exit 2 that stays 2 after its retries disclosed in the hand-off for review to re-run, never blocked; a lane whose fix build inherited its plan skips the plan-conformance line and runs only the replay; the plan gains a ## 分析对照 section mapping each item of the ticket's ## 分析 — each old test and document obligation, each risk, each decided point — to a unit or a stated reason, a decided point first and an older base's file:line references re-checked; the develop build step's line budget rises from 190 to 215; no upgrade action, texts only)
// - the v0.2.4 section appended with the build fast check reusing green runs by key and the per-unit bar narrowed to the touched roots (polyforge#182: fast_checks.py --repo reuses a green command whose key — its text, its root's subtree tree hash of the working tree, its sorted declared prerequisites — is unchanged, records the entry reused with its original log kept and carries an unselected green entry; --phase fast and a repeatable --root narrow the per-unit run to the named roots, the scoped selection staying the close's own; the logs move one directory per run; --close-scoped reuses by the same key with the whole-repo head comparison gone; no upgrade action)
// - the v0.2.4 section appended with the review-firstpass delivery metrics and trial arms (polyforge#209: --events reads a Cell's exported event files for wall median/p90, owner-wait-adjusted effective time, per-file delivery, rework, first pass, infra failures per model and model-class candidate switches with the 503 subcount; the cohort manifest's arms group the same metrics with per-run detail rows, a missing line and the delivery block's run set, and without --events the arm keeps size/first pass with the event fields unknown; the estimate line is read only in `## 分析` -> `### 1.` per repository, a malformed line voiding that repository alone and the summary counting `estimate unknown` apart; no upgrade action)
// - the v0.2.4 section appended with the hand-off gate (polyforge#211: develop's build and sync declare fast_check_proof — a pass result at HEAD for every repo the round moved, an unchanged repo and a fast-forward exempt, a start the record does not carry not exempt; the owner releases a red the change did not cause with --per-owner and the stamp records it; build 3c re-runs the proof line after its last commit and sync runs it after a merge that moved a repo)
// - the v0.2.4 section appended with the fast checks' baseline triage (polyforge#212: a unit still red after its flaky re-run is judged on the merge-base through the one shared entry pfstep/preexisting.py — base worktree, declared base_setup, the unit's targeted re-run there; the classes land in the result file's details.baseline and details.reds[], only a same-signature base failure is pre_existing and exits 0, a fresh or unsettled red keeps the existing rules and the owner's release path; --close-scoped takes --unit-runs protecting this change's own test commits, and the pre-existing exclusion runs the command's confirming re-run in verification's skip form)
// - the v0.2.4 section appended with the subagent process lifecycle and the cleanup_failed park (polyforge#200: the pi subagent tool's per-task timeoutSeconds — positive integer seconds, default 1800, from the child's actual start — stops the child and its PF_SUBAGENT_ID-marked descendants TERM->KILL with bounded waits and reports a timed-out failure carrying timedOut and the effective value; a step-end cleanup that cannot prove the step's processes gone parks blocked kind cleanup_failed after its path's records — a kept hand-off settles, a failed dispatch retries, an open ask re-enters — with the watch kind, the panel label and pf answer's continuation; pi_subagents stays default-off)
// - the v0.2.4 section appended with the dev channel's comment-only interface exception (polyforge#219: a modified .go file on a tools/aihub-interface-paths.conf path whose two versions differ only in Go comments passes as comment-only, judged by the green tree's own tools/gocommentonly judge built from the green commit's checkout, with one info line naming the file and no total-list WARN; every other shape — code of any size, a new, deleted or renamed file, a mode change, a non-.go path, an unparseable version, a missing or broken judge, a changed directive comment or cgo preamble — refuses fail closed exactly as before, so the exception needs the next green tag after the change to take effect)
// - the v0.2.4 section appended with the plan mapping the ticket's decided rulings (polyforge#221: facts.py plan-conformance reads the work item's content for every section opening ## 已定 — the owner-ruling section, before the analysis — numbers its items across the sections, a prose paragraph one item, and requires each mapped in the plan's new ## 已定对照 section to a unit, units.json's id else a bold ## Units id, or a stated none reason; an unmapped ruling is red and named with its number and text so the close cannot hand off while build's close and review run the same one line, a ticket without such a section asks for none and an unmaterialized work item reads as no ruling, a corrupt one exit 2, no project named; a plan predating the change fails the next re-run close red with every unmapped item named until the section is added, an inherited plan keeps skipping the line; the develop build step's line budget rises from 215 to 222; no upgrade action beyond the next pf install, texts and the one engine entry)
// - the v0.2.4 section appended with the redo verb for an old ticket's analysis (polyforge#233: pf file analysis redo <id> archives the active ## 分析 verbatim in ## 历次分析 in the same CAS as the pending marker, persists the request before the CAS and survives a restart, dispatches the create-time analysis prompt through the narrow write path, refuses a claimed/running/terminal ticket or a live local job/task/request unchanged, keeps confirm's meaning (an early confirm abandons the round), and limits the strong guarantee to the local daemon — another machine relies on the unconfirmed marker; daemon and CLI both need the new verb, no database or configuration migration)
// - the v0.2.4 section appended with the step tier catalog (polyforge#143: the Host-only [step_tiers] table of cli.toml — one row per tier of recommended <harness>:<model> candidates, live on reload, refused in a named Cell's file; doctor's step tiers catalog row warns when a user-written candidate sits outside it and skips on an empty catalog; the catalog never gates — a pi candidate's admission stays the Cell's step-agent/models.json check; a pf older than this release refuses the whole cli.toml on the unknown section, so a downgrade or a mixed CLI/daemon pair empties the table first)
// - the v0.2.4 section appended with the pi sub-agent compatibility gate (polyforge#227: with pi_subagents on, every dispatch validates all six built-in resources (guard and SOURCE.md included) and runs a real capability probe — the installed pi loads the built-in extensions against a loopback fake provider with a fake key, the subagent tool must be registered, callable and its controlled refusal returned to the model, and the session settles — inside ONE 10-second budget including process recovery; refusals keep the classes pi_version, pi_flag, pi_api, pi_tool_registration and pi_timeout (a failed resource validation is pi_resources and an invalid switch value pi_subagents_invalid), no version floor exists, successful verdicts are cached in memory per resolved target + entry fingerprint + version + resource digest with concurrent same-key callers sharing one probe and failures never cached, off/empty probe nothing, and an on dispatch with a failing check is refused at that dispatch before its prompt; the driver's prompt fact comes from the verified capability)
// - the v0.2.4 section appended with the container supervisor and the upgrade drain (polyforge#160: pf supervise is the workstation container's entry point — it watches the daemon, Pi Web and --with-aihub the aihub server, restarts a dead child, ends with the daemon's 0/78 and forwards a stop once with a >= 45s grace; under it pf daemon ensure is a successful no-op and pf doctor passes the supervision row, tmux no longer required there; pf ops drain --upgrade [--force] sets a Host-wide refusal of new work — DAEMON-409 on every Cell — and answers idle/busy/force, the refusal ending with the daemon restart; install.sh does not use the gate yet, that integration is its own ticket)
// - the v0.2.4 section appended with the workstation image and compose (polyforge#161: dist/workstation/ ships the base image — podman rootful with crun inside, catatonit as PID 1, a cgroup-init entrypoint handing the machine to pf supervise — and the compose file pinning the measured minimal outer set: SYS_ADMIN and NET_ADMIN, the pinned seccomp file (moby's default template plus pivot_root, SHA recorded), private cgroupns, AppArmor/systempaths unconfined, no privileged/devices/docker.sock; boot modes are the no-aihub and aihub compose profiles, PI_WEB_PASSWORD required, the container environment an explicit list plus the whitelisted PI_* families (PI_TEST_* never crosses); smoke.sh boot/env/podman-verify is the acceptance driver, the aihub and env halves needing the Pi Web component in the data volume (84-components); inside, keyring=false (the pinned profile blocks add_key) and BUILDAH_ISOLATION=chroot (buildah's build-network ns open needs CAP_SYS_PTRACE the minimal set has not; the daemon's env allow-list carries that one name to every step); opt-in, nothing on a host changes, the registrations being the dist component in verify-scope.conf and a root .dockerignore the release and verification builds never read)
// - the v0.2.4 section appended with the component seed and install transaction (polyforge#162: the workstation image's final layer carries the Node runtime and one complete read-only seed at /opt/polyforge/seed/releases/<ver> — the release checkout, bin/pf, Pi Web built with its production dependencies, the two pinned harness packages — pinned by the manifest seedtool writes and verifies inside the build, with the version and TARGETARCH build arguments as the release pipeline's injection points; internal/polyforge/components ships the install transaction the first boot and #92 share — releases/<ver> with current/previous at the root, current the single commit point, newer seeds upgrading and older ones never downgrading, the same version writing nothing, every corruption or cross-channel seed refused with current untouched, journal-based interruption recovery, and the pre-#162 layout (<data-dir>/release/current) refused through the install data-directory input with a migration note; the components volume and first-boot wiring are the later 84-components units, the host installer untouched)
// - the v0.2.4 section appended with the runtime paths and the upgrade-restart exit (polyforge#175: inside the image — judged by the seed manifest at /opt/polyforge/seed — the supervised daemon, aihub and Pi Web's PF_BIN launch /components/current/bin/pf resolved afresh at every start, the supervise flag defaults sit under /components/current, doctor's layout rows judge the components current with image fix texts and refuse the pre-#162 <data-dir>/release layout with a migration note, the base pf moves to /usr/local/libexec/polyforge/pf exec'"'"'d by the entry point by absolute path, and a daemon exit 75 relaunches at once with no failure backoff — 0/78, the stop window and the failed-start backoff unchanged; the host installer untouched, the 75 trigger itself being #92's)
// - the v0.2.4 section appended with the first boot: identity, config and the persistent volumes (polyforge#176: six independent volumes — pf-home owning /root whole with the data dir nested inside it, the components volume, the AIHub store, /workspace beside the existing polyforge-data and podman-storage; the aihub boot becomes the default (workstation, profile aihub) with workstation-noaihub the explicit opt-out; pf first-boot runs before supervise and installs the seed, establishes the daily identity in-process through the new pf aihub init entry (no listener, refused in step/task env and beside a live server — a fresh store never gets the server's bootstrap admin), writes cli.toml's default Cell (container_engine podman, the /workspace mapping), merges the harness references toward /components/current and publishes the phase record <data-dir>/workstation/first-boot.json, never a credential; a completed boot skips, an interrupted one resumes without duplicating the user and with the in-progress record — not the environment — as the authority for the choice (owner ruling of 2026-11-20 on review r1#1), done-without-cell or cell-without-record refuses to start; the external mode takes WORKSTATION_AIHUB_SERVER/KEY/PROJECT from the environment and creates nothing remote; smoke first-boot [--external] asserts the whole half with a counting stub, allowing only POST /api/v1/machines/heartbeat and rejecting creation or unknown requests)
// - v0.2.4 容器内组件更新（polyforge#190：版本卷、排空、状态重连、退出码 75 与回退边界）
// - the v0.2.4 section appended with the workstation release image (polyforge#86: buildx builds linux/amd64 and linux/arm64 before the claim and pushes after it, workstation-image.digest joins SHA256SUMS and the manifest, --verify checks the index digest, both platforms and the public channel's anonymous read, resume and the fresh-refusal cover both images, the preflight demands buildx and arm64 binfmt, a suffixed line must set RELEASE_WORKSTATION_IMAGE, and the image exports the host-side files from /opt/polyforge/host-files)
// - the v0.2.4 section appended with the mechanical facts gate (polyforge#241: develop's build declares facts_proof — facts.py handoff summarises build --replay, plan-conformance, carries, analysis and the deterministic test_weakened markers into one pf-step-result/1 at the declared path, any deterministic hit refuses done and is returned hit by hit (an existing test changed outside the plan's write set included), an unjudged sub-item is not_judged while carries keeps exit 2 no pass; review recomputes the same facts — a gate-covered mechanical hit alone is non-blocking and recorded as the gate should have refused it, and a bypassed or forged gate is blocking guarantee; documented in the workflow reference, bundles, concepts, commands and the develop README)
// - the v0.2.4 section appended with review-firstpass blocking findings and the suspected false-positive rate (polyforge#242: --events reads every artifacts/review.md version from the capsule's git history — the stamped hand-off sections when no history is readable, never both — extracts each blocker, chains it by the `r<n>#<k>` reference and the owner's asks.jsonl rulings, and reports the outcome, the rate by class and by model with the unknown reasons counted apart; with --csv it writes one row per chain to <csv>.blocking.csv and the existing CSV gains no column; no upgrade action)
// - the v0.2.4 section appended with the low-star question card's automatic reply (polyforge#239: a card whose every row is ★/★★ is answered by the daemon's reserved `daemon:auto-recommendation` after the Cell's `ask_auto_reply_timeout` (default 30m) with the real elapsed wait, never the threshold; a ★★★ row, an unparsable/missing star, a non-strict or second table, no trustworthy T0, a protected_stop/gate, an unverifiable lane, or a confirm_plan ticket keeps waiting; the automatic line is never a `--per-owner` authorization and the decision feed shows the fixed 「已自动按推荐继续」 entry; two Cell/live keys ask_auto_reply_enabled (unset = on) and ask_auto_reply_timeout, live on reload; no upgrade action beyond the new pf, a pre-change wait without an awaiting record is never auto-answered)
// - the v0.2.4 section appended with the landing lock's lease base (polyforge#247: AIHub's leases/lease_waiters/repo_aliases tables in the v0.2.4 window, the three signed lease routes and lookup-by-request-id authorized by the machine operator, the ticket project write and current session, the server-clock 300 s lease / 60 s waiter liveness / FIFO order with a SHA-256-only token, the daemon's private request journal (request id / key / cycle, no token), the probe answering apply on a database that already ran the old v0.2.4, an idempotent upgrade and a rollback dropping the lease tables; upgrade the AIHub server first, no lane changes in this unit)
// - the v0.2.4 section appended with the landing lock's lane interval and before-merge check (polyforge#248: the lane-declared landing_lock: {enter, exit} interval, develop and epic declaring sync..merge, the daemon holding the server landing lease across it and releasing on an exit, a leave, an ask or a lost lease; a lost lease and an ask of a non-gate step re-enter at enter charged to no rewind while a gate's ask resumes the gate (owner 1A); the in-memory mergeLocks deleted, micro/integrate single-dispatch locks and merge.py/revert.py's pf step lock-check on the same server lease; upgrade AIHub first, then the daemon, old capsules drained)
// - the v0.3.0 section appended with group conversations (polyforge#288: named groups beside direct messages — created with first members, the creator alone adds (a newcomer's cursors at the newest message), any member leaves (its member row deleted), send by conversation id, deleted with their messages and member rows by the creator alone, members-only reads and writes with admins included (AUTH-403/CORE-404) while an admin still reads direct conversations, a ≤128-byte name and ≤64 members — and the deploy/sql/v0.3.0 rebuild of the conversations table that keeps every direct row, run with foreign_keys OFF, its rollback deleting the window's groups; AIHub first to use groups, a pf shipped before its AIHub keeps the direct verbs and fails the group verbs explicitly (HTTP-405/HTTP-404/CORE-400), the AIHub deployed at the release tag)
// - the v0.3.0 section appended with one workspace directory mapped by several Cells (polyforge#291: (directory, project) names one Cell — a directory several Cells map with disjoint projects is valid, the same project there or a strict nesting across Cells a conflict, a mapping write that would add a conflict with another Cell's file refused DAEMON-409 before it lands, any Cell's reload conflicting with another Cell's live mapping DAEMON-409 and unapplied (a named add or repair left invalid, a named Cell also judged against the files); the cwd resolution picks the Cell by the command's project (--project, <project>#<seq>, a project-keyed config key) and refuses DAEMON-400 with nothing sent when none picks one, the fall-to-default gone; queue/msg contacts/task list list every candidate Cell with a CELL column, the --cwd reads answer the union, pf init writes every mapping Cell's file, the session-start ops role interactive --if-unset asks every candidate Cell, ops end-session routes by <project>#<seq>; a yaml project key this Cell does not map no longer refuses its claim, doctor warns; CLI and daemon upgrade together, split a shared directory before downgrading to v0.2.4)
// - the v0.3.0 section appended with Claude steps on the operator's default Claude config (polyforge#292: claude steps, tasks and summarize dispatches run on ~/.claude of the daemon's user with no CLAUDE_CONFIG_DIR and the argv unchanged, the doctor judging ~/.claude — an env-block credential or an OAuth login passes — and warning about an env block overriding an adapter switch or setting CLAUDE_CONFIG_DIR and about sandbox, a named Cell without a Claude credential of its own, the account page writing ~/.claude only; upgrade: credential into ~/.claude first, optional projects/ copy, keep claude-config until no rollback)
// - the v0.3.0 section appended with project self-service (polyforge#286: any human user's unscoped key creates a project and its creator becomes the maintainer, maintainers and admins add, re-role and remove members through the project PATCH, the last maintainer neither removed nor demoted (CORE-409 LAST_MAINTAINER), member rows gain display_name and user_type, GET /api/v1/me and GET /api/v1/users/search are new, the search open to an admin or a human maintainer of an active project (corrected in place); no SQL, old pf unaffected)
// - the v0.3.0 section appended with a work-item list over a slow link (polyforge#286: every /api/v1/ answer of 1 KiB or more gzip-compressed for a client accepting gzip, Vary: Accept-Encoding, never the inbox long-poll, a flushed stream, a non-text answer, /git/ or /web/, Go clients — old pf included — decompress transparently and the daemon relays plain JSON; GET /api/v1/work-items/summary answers the list rows without bodies plus content_facts, read by pf queue --summary, list mode only; both list routes page — created_at DESC, id DESC, next_cursor always present and "" on the last page, ?after= / pf queue --project P --after, an unfiltered walk listing every row once while a status/bundle/attr filter can miss a row leaving or entering it mid-walk (corrected in place), total the page count, no after = the old answer; no SQL, a new pf before its AIHub fails --summary CORE-404 and --after for the missing next_cursor, never falling back)
// - the v0.3.0 section appended with unbound Cells (polyforge#286, owner 2026-12-01 superseding the finding 9 ruling: a Cell may have no [workspace] section — data plane served, execution plane closed with execution_disabled on /status, /profiles and pf cell list; pf config unset may remove the last section and the reload closes the plane live, refused DAEMON-409 while the Cell holds a job of any state, a queued or claiming submit or a running task, a blocked work item not counted; the first section reopens it, another closed reason kept, the [workspace] outcome detail says which; a set adding a project another section of the Cell maps is refused naming that workspace; doctor reads an unbound Cell as warn "unbound" and a machine whose every Cell is unbound is legal too (corrected in place: doctor warns, pf daemon ensure and tools/install.sh start the daemon, refused only with no Cell holding an api_key or a config that does not load), on an unbound Cell recall, remember and file create send any --project and AIHub decides while no --project is refused naming the unbound Cell (queue too), a bound Cell unchanged; a closed Cell takes no round-robin turn; no AIHub change or SQL, pf only, rollback needs nothing)
// - the v0.3.0 section appended with the AIHub store's own tools (polyforge#286, the built-in AIHub P0: pf aihub init takes --email/--display-name/--role/--project/--key-name with the old identity as defaults and writes schema.json, pf first-boot writes none; pf aihub migrate applies the embedded deploy/sql versions from v0.3.0 on with deploy.sh's semantics, each recorded in schema.json ahead of its upgrade.sql and marked applying until it committed (AHREV L1; a failed run takes it out only when it cannot be in the store — REVIEW-G; an earlier v0.3.0 dev build reads a marked v0.3.0 as applied, accepted), --check exit 3; pf aihub snapshot/restore; the server start gate aihub-schema-newer/aihub-schema-pending only on a store with schema.json; no SQL, no config change)
// - the v0.3.0 section appended with the summary rows' child count (polyforge#286: every GET /api/v1/work-items/summary row carries child_count, the number of work items naming it their parent of any status, a detached child not counted, one query per page, kept by pf queue --summary's merged document; a row with children is an epic (no kind column), the workstation types its rows from it; no SQL, an AIHub before it sends no key and a reader sees no children, old pf ignores it, rollback needs nothing)
// - the v0.3.0 section appended with workflow steps resolving their tier through the Host catalog (polyforge#286, option A: the Host cli.toml [step_tiers] catalog is a level of every step's chain — a model_tier T step takes its T row below the workspace yaml's steps/tiers lists and above the lane's defaults.tiers.T, a step with no tier its default row below steps.<project>.default.models and above the lane's defaults.model_candidates, per-ticket overrides on top; read live at every dispatch, admission unchanged; pf workflows --cwd and pf doctor's workspace yaml row resolve through it, the step tiers catalog row no longer lists default as undeclared; the task lane (pf task, msg analyze/prompt, the pre-submit analysis) takes the same tail — task key, then the yaml default, then the catalog's default row, its DAEMON-400 naming all three (corrected in place); existing machines: a step without a workspace list moves from the lane's list to the catalog row and a task spawn refused for want of a list now runs on it; no SQL, rollback needs nothing)
// - the v0.3.0 section appended with pf first-boot recording the AIHub store's schema set (polyforge#286: the InitOptions.RecordSchema opt-out deleted with the retired dist workstation, so the first boot's in-process pf aihub init records schema.json on the new store like the subcommand; an already initialized store is never re-initialized and keeps no schema.json; pf aihub init unchanged; no SQL, rollback needs nothing)
// - the v0.3.0 section appended with the single-container workstation image retired (polyforge#286, owner ruling: dist/workstation removed from the repository; release.sh no longer builds, pushes or verifies the workstation image — five payload assets plus SHA256SUMS and release-manifest.json, workstation-image.digest gone, no buildx/arm64 preflight, no Workstation image notes section, RELEASE_WORKSTATION_IMAGE no longer read; machines on published v0.2.x images keep running and docs/workstation.md keeps describing them, the package's tags from v0.3.0 on are another product; pf first-boot, supervise and components stay; no SQL, no config or AIHub change)
// - the v0.3.0 section appended with pf aihub restore never leaving the data dir open to a new empty store (polyforge#286 review G-3: restore's two renames D -> Q, D.restore -> D run under a swap lock, an exclusive flock on D's parent held for those syscalls only, which every opener of the store takes while it finds or creates D; an opener finding D gone with D.restore present, a restore killed between the renames, is refused aihub-restore-interrupted and creates nothing, the same restore command finishes; no SQL, no config change, rollback needs nothing)
// - the v0.3.0 section appended with pf first-boot removed (polyforge#286, owner ruling 2026-12-02: the verb, its command-reference section and its skill verb page deleted — nothing in v0.3.0 called it, a published v0.2.x image boots with its own base pf; pf supervise, pf components and pf aihub init unchanged)
// - the v0.3.0 section appended with the upgrade drain letting a settled pause through (polyforge#286, GATE28: POST /ops/drain counts a paused job whose pause close finished — SessionEnd(paused) landed or the hub's verify confirmed it after a restart, no close pending or parked, no resume attaching — as idle, marked pause_settled on GET /status; any other job still 409; the connection rotation's safe-idle wait unchanged; in-memory marker, no state.json field, no SQL, rollback needs nothing; a pause whose session-end(paused) failed settles only after a daemon restart — restart or --force, REVIEW-G)
// - the v0.3.0 section appended with the TS pf (polyforge#286, dev.29: the execution engine runs in the station the launcher keeps alive — pf daemon/ensure, pf supervise, pf components, tmux, exit 75 and daemon.lock gone, the same daemon.sock now 0600; pf a single-file JS CLI, pf aihub handed to the Bundle's Go AIHub binary; step/task identity by the in-memory PF_STEP_TOKEN/PF_TASK_TOKEN, a dead token refused DAEMON-403 never falling back; removed: pf cell, pf profile, config reload/migrate/workspace, --expect-state, migrate cell-layout, ops role/shutdown/models/unclassified, task spawn, msg analyze/prompt, the decision feed, watch --demand and summarize, the listed doctor rows and flags, adopt kept; the Pi extension self-check replacing the #227 probe, no pi_flag; config writers on a <file>.wlock directory; no host-installed pf and no pf release binary, a bare-metal machine moving to a host through the export kit (data dir and Cell bindings read, API keys and other cli.toml settings entered again); the shared AIHub image running /aihub (cmd/aihub), deploy.sh reading both layouts; before upgrading cells-v1 and no root summarize:/memory_policy: in a yaml; pause or drain, upgrade the Bundle, pf resume; rollback needs nothing)
// - the v0.3.0 section appended with Pi Web leaving the repository (polyforge#286, dev.30: pi-web/ deleted; the formal release carries aihub-image.digest, SHA256SUMS and release-manifest.json without the Pi Web tarball, --verify refusing a release that still carries it; deploy.sh --component pi-web an unknown component, exit 2; an installed Pi Web untouched, a reinstall naming a release that still carries the tarball; CI, make check and the verification bar without the Pi Web bar and pf CI full-e2e, the go group kept, the verification image without the second Chromium; /pi-web/ ignored for an older checkout; rollback needs nothing)
// - the v0.3.0 section appended with the failure-classification lists matching plain text (polyforge#286, dev.30 RE2SUB: [daemon] transient_error_patterns/model_error_patterns items are case-insensitive substrings, no longer RE2 — the RE2 port deleted; a regex value now matches its literal text, dev.29's refused values accepted, pf config set notes a regex character; rollback: dev.29 refuses the whole [daemon] table on a value that is not valid RE2, remove or rewrite it first, pf config unset works on dev.29 and the station retries its engine; no SQL)
// - the v0.3.0 section appended with the AIHub upkeep (polyforge#286, dev.30 AIHUBMAINT: the hourly janitor gives every bare repo a full git gc at least once a week instead of the never-firing gc --auto, oldest first, one at a time, at most the share that brings every repo round within the week, a gc past 10 minutes killed with its process group, logged and retried later, each gc logging the size before and after, the last full gc time in the repo's pf-last-full-gc file; after each pf backup the aihub-<time>.db snapshots beyond the newest --backup-keep (default 3) are removed, the new one always kept, nothing at start-up or after a failed write, no other file touched; the first backup after the upgrade removes the surplus old snapshots; no SQL, no HTTP change, rollback needs nothing)
// - the v0.3.0 section appended with three temporary failures switching the model and the stack=none close (polyforge#286, dev.30 G9FIX: a step's third rate-limit or upstream-transient death in a row on one model switches to the next candidate in a new conversation naming the switch, the backoff restarting, the last candidate retrying with the backoff doubling to 3 min; a task follows the same rule and an outage-capped analysis is re-queued once; a stack=none repository's close runs its conf commands as its whole selection; no SQL, no config key, no on-disk shape; rollback needs nothing)
// - the v0.3.0 section appended with a [summarize] table read as nothing (polyforge#286, dev.30 D4: the table still loads whatever its rows say and nothing uses it, pf config set|unset summarize.* refuse an unknown key, pf config list no longer lists the three keys, nothing rewrites the file; dev.29 validates the table, so a hand-edited one is fixed or deleted before rolling back)
// - the v0.3.0 section appended with pf ops status dropping its model-health line (polyforge#286, dev.30 D6: no station sent a summary, so the line always said none; gone with the status contract's model_health member and model-health.json in the pre-Cell layout check; a script matching the line stops expecting it; rollback needs nothing)
// - the v0.3.0 section appended with deploy.sh dropping --component and the release preflight no longer requiring tar (polyforge#286, dev.30 DOCSPW: --component aihub is an unknown flag, exit 2, refused before any work; the preflight verdict lines name no component; release.sh's preflight tool list loses tar, which nothing used since the Pi Web tarball left)
// - the v0.3.0 section appended with a dropped terminal kept 30 minutes and the terminal on a phone (polyforge#286, dev.30 M-TERM: the Shell tool, panel, close button and settings section renamed 终端; detachedGraceMs 5 -> 30 minutes on the desktop as on a phone, owner Q2, the page trying as long and its ended text saying 30; on a phone a key bar with sticky Ctrl/Alt, a status line, a long-press menu with copy-everything-shown, paste through the app's readClipboard, A-/A+ in a 44 px tab bar not saved, the 30-minute banner, defect A and B fixed; no route, stream message, on-disk shape or SQL; rollback: dev.29 keeps 5 minutes again)
// - the v0.3.0 section appended with YAML and JSON syntax errors in new words and a few rare YAML forms read differently (polyforge#286, dev.30 COMPAT: npm yaml parses and compose.ts builds yaml.v3's node trees, the typed-decode texts kept; JSON.parse under gojson; the forms dev.29 read and dev.30 refuses, and the three dev.30 reads and dev.29 refuses; rollback: rewrite a hand-written file in one of those three)
// - the v0.3.0 section appended with the host page's AIHub dashboard replacing the AIHub page (polyforge#286, dev.30 DASH-UI: left-rail 「AIHub」 with four read-only pages and a remembered lens; the bottom-left aihub link and /app/aihub gone, not redirected, /app/* answers the main page; ?work-item= no longer opens the 工单 panel; client-state.json gains dashboardAihub/dashboardTab/dashboardLens/dashboardPanel and stops writing aihubTheme; no route, stream message or SQL; rollback: dev.29 ignores the unknown keys)
// - the v0.3.0 section appended with a repeat pf pause finishing a pause aihub did not take and a project delete taking its comments (polyforge#286, dev.30 SMALL2: Stop's turn calls repeatPause for a paused record — verify, then the reconcile's replayPause while aihub says running, settle as is when it says paused with clean_pause, 503 nothing changed when unanswered; a parked pause or a pending close of a paused record now answers its 409; DeleteProject's cascade deletes wi_comments of the project's work items; no state.json field, no SQL, rollback needs nothing)
// - the v0.3.0 section appended with the dev.28 rollback window closing (polyforge#286, dev.30: from dev.30 only a rollback to dev.29 is supported, every dev.30 section naming what it needs; a host upgrading straight from dev.28 keeps dev.28 as previous and its fallback or revert to dev.28 is untested; the page split needs nothing; no SQL)
// - the v0.3.0 section appended with the shared AIHub deploying from the dev channel and a deploy deleting a backup only by name (polyforge#286, dev.30 DEPLOYFIX: release.sh --channel dev --version --commit with --dry-run or --confirm publishes a GitHub pre-release, the formal path ignoring dev tags; deploy.sh --running-image for the tagless hand-deployed dev.25, a dev target probing its core deploy/sql dir, BACKUP_KEEP (default 3, all) and --confirm-prune before any prune, the plan naming the AIHub snapshots the next pf backup removes; no stored shape or SQL, rollback needs nothing)
// upgrade-sections:end
// The file is only routed to, from the install ops page and the README
// landing page.
func TestW254UpgradeByteIdentical(t *testing.T) {
	raw := []byte(w254Read(t, "docs/upgrade.md"))
	sum := sha256.Sum256(raw)
	if got := hex.EncodeToString(sum[:]); got != "3d3c39a3ab1898628e4c74d43a7e69bf35ce73e8bb78c7235f5b4c9e17cafc7a" {
		t.Fatalf("docs/upgrade.md must stay byte-identical (only routed to, never rewritten): sha256 %s != the pinned pre-move sha256", got)
	}
	// the list beside the pin: one whole `// - ` line per appended section
	// between the markers (the daemon's mechanical merge unions whole lines
	// only)
	self := w254Read(t, "test/w254_docs_set_acceptance_test.go")
	b, e := strings.Index(self, "\n// upgrade-sections:begin\n"), strings.Index(self, "\n// upgrade-sections:end\n")
	if b < 0 || e < b {
		t.Fatal("the pin's comment must keep its list between `// upgrade-sections:begin` and `// upgrade-sections:end`")
	}
	for _, l := range strings.Split(self[b+len("\n// upgrade-sections:begin\n"):e], "\n") {
		if !strings.HasPrefix(l, "// - ") {
			t.Fatalf("each line of the pin's list is `// - <one appended section>`, got %q", l)
		}
	}
	install := w254Norm(w254Page(t, "docs/install.md"))
	if !strings.Contains(install, "upgrade.md") {
		t.Fatalf("docs/install.md is the ops page that routes upgrading — it must link docs/upgrade.md; no upgrade routing exists on the page")
	}
	if readme := w254Norm(w254Read(t, "README.md")); !strings.Contains(readme, "docs/upgrade.md") {
		t.Fatalf("the README landing page must link docs/upgrade.md (upgrade history stays put, routed from the landing page)")
	}
}

// TestW254ContributingGuide: the contributor guide lives under docs/,
// references AGENTS.md as the sole binding rule list (restating no
// rule), and exactly one pointer line is appended to the end of
// AGENTS.md pointing back at the guide.
func TestW254ContributingGuide(t *testing.T) {
	guide := w254Norm(w254Page(t, "docs/contributing.md"))
	if !strings.Contains(guide, "AGENTS.md") {
		t.Fatalf("docs/contributing.md must reference AGENTS.md as the sole binding rule list (the guide restates no rule); AGENTS.md is never named")
	}
	agents := w254Read(t, "AGENTS.md")
	if !strings.Contains(agents, "docs/contributing.md") {
		t.Fatalf("AGENTS.md must gain exactly one appended pointer line to the contributor guide (docs/contributing.md); no such pointer exists")
	}
}

// TestW254SkillSedimentationPointer: skills/polyforge/SKILL.md gains
// exactly one pointer line for sedimentation — when the user repeatedly
// walks the same flow, the agent is directed to read the docs'
// bundle-authoring chapter and propose sedimenting the flow into a
// custom bundle.
func TestW254SkillSedimentationPointer(t *testing.T) {
	skill := w254Norm(w254Read(t, "skills/polyforge/SKILL.md"))
	if !strings.Contains(skill, "docs/bundles.md") {
		t.Fatalf("skills/polyforge/SKILL.md must carry the sedimentation pointer — directing the agent to the docs' bundle-authoring chapter (docs/bundles.md) to propose sedimenting a repeatedly-walked flow into a custom bundle; no pointer to the chapter exists")
	}
	if !regexp.MustCompile(`(?i)sediment`).MatchString(skill) {
		t.Fatalf("skills/polyforge/SKILL.md's added pointer line is the sedimentation prompt — propose sedimenting the repeatedly-walked flow into a custom bundle; no sedimentation wording exists")
	}
}

// TestW254ReferencePages: the reference set exists — commands (indexing
// the authorities: `pf help` and the skill verbs, no second flag table),
// config (covering the real config surface: cli.toml, .polyforge.yaml,
// the workspace and daemon tables, models and memory_policy), UDS
// routes, failure codes, release/build-test.
func TestW254ReferencePages(t *testing.T) {
	for _, p := range []string{
		"docs/reference/commands.md", "docs/reference/config.md",
		"docs/reference/uds-routes.md", "docs/reference/failure-codes.md",
		"docs/reference/release.md",
	} {
		w254Page(t, p)
	}
	cmds := w254Norm(w254Page(t, "docs/reference/commands.md"))
	var missing []string
	for _, what := range []struct{ token, want string }{
		{"the `pf help` authority", "pf help"},
		{"the skill-verb authority", "skills/polyforge/verbs"},
	} {
		if !strings.Contains(cmds, what.want) {
			missing = append(missing, what.token)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/reference/commands.md indexes and points to the command-shape authorities — it never references: %s (no second hand-maintained flag table)", strings.Join(missing, ", "))
	}
	cfg := w254Norm(w254Page(t, "docs/reference/config.md"))
	missing = nil
	for _, what := range []struct{ token, want string }{
		{"the cli.toml surface", "cli.toml"},
		{"the .polyforge.yaml surface", ".polyforge.yaml"},
		{"the models key", "models"},
		{"the memory_policy key", "memory_policy"},
		{"the workspace mapping table", "workspace"},
		{"the daemon table", "daemon"},
	} {
		if !strings.Contains(cfg, what.want) {
			missing = append(missing, what.token)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/reference/config.md covers the real config surface — every cli.toml / .polyforge.yaml key, each once, in one place — it never covers: %s", strings.Join(missing, ", "))
	}
}

// w254PrivateIPRe matches an RFC1918 private IPv4 literal — the class
// of internal identifier the public-tree scrub removed; no doc example
// may carry one.
var w254PrivateIPRe = regexp.MustCompile(`\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b`)

// TestW254NewDocsClean: every new/moved page (and the README landing
// page) is English-only, and no example carries an internal identifier
// (a private-network IP literal; the public tree stays clean).
func TestW254NewDocsClean(t *testing.T) {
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

// TestW254InTreePointersFollowMoves: the in-tree surfaces that pointed
// at the moved README sections point at the new locations — the CLI's
// extension-point strings (`pf help extensions` names docs/extending.md),
// the skill's extensions fragment, the lanes' README.md daemon-flag
// pointer, and the design reference's contributing pointer.
func TestW254InTreePointersFollowMoves(t *testing.T) {
	root := w254Root(t)
	var stale []string
	if cli := w254Read(t, "packages/pf-cli/src/kernel/command.ts"); !strings.Contains(cli, "docs/extending.md") {
		stale = append(stale, "packages/pf-cli/src/kernel/command.ts's extension-point pointer strings still name no docs/extending.md location")
	}
	if ext := w254Read(t, "skills/polyforge/verbs/extensions.md"); !strings.Contains(ext, "docs/extending.md") {
		stale = append(stale, "skills/polyforge/verbs/extensions.md points at no docs/extending.md location")
	}
	lanes, err := filepath.Glob(filepath.Join(root, "workflows", "*", "README.md"))
	if err != nil || len(lanes) == 0 {
		t.Fatalf("glob workflows/*/README.md: %v (%d lanes)", err, len(lanes))
	}
	for _, lane := range lanes {
		if body, err := os.ReadFile(lane); err == nil && strings.Contains(string(body), "README, `pf daemon` flags") {
			stale = append(stale, filepath.Join("workflows", filepath.Base(filepath.Dir(lane)), "README.md")+" still points its daemon-flag budget at README")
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
