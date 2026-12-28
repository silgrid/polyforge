package memory

// The doc.module-map convention: one memory per revision, titled
// "<repo>/<module> rev<N>", tagged with the repo and the module, with a
// "baseline @<commit> <YYYY-MM-DD>" line in its body.

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/silgrid/polyforge/internal/common/api"
)

const moduleMapType = "doc.module-map"

var (
	moduleTitleRe = regexp.MustCompile(`^(?s)(.+) rev([0-9]+)$`)
	baselineRe    = regexp.MustCompile(`^baseline @[0-9a-f]{7,40} [0-9]{4}-[0-9]{2}-[0-9]{2}$`)
)

type moduleKey struct{ repo, module string }

// parseModuleTitle reads "<repo>/<module> rev<N>": the key is cut at the first
// "/", both segments are non-empty without white space, N >= 1. No key is ever
// guessed for another title.
func parseModuleTitle(title string) (key moduleKey, rev int, ok bool) {
	m := moduleTitleRe.FindStringSubmatch(strings.TrimSpace(title))
	if m == nil {
		return moduleKey{}, 0, false
	}
	repo, module, cut := strings.Cut(m[1], "/")
	if !cut || !segmentOK(repo) || !segmentOK(module) {
		return moduleKey{}, 0, false
	}
	n, err := strconv.Atoi(m[2])
	if err != nil || n < 1 {
		return moduleKey{}, 0, false
	}
	return moduleKey{repo, module}, n, true
}

func segmentOK(s string) bool {
	return s != "" && !strings.ContainsFunc(s, unicode.IsSpace)
}

func hasBaselineLine(body string) bool {
	for line := range strings.Lines(body) {
		if baselineRe.MatchString(strings.TrimSpace(line)) {
			return true
		}
	}
	return false
}

// checkModuleMap names every missing piece in one refusal. body is the document
// body Create stores, client frontmatter dropped.
func checkModuleMap(typ string, title *string, tags []string, body string) error {
	if typ != moduleMapType {
		return nil
	}
	var missing []string
	got := "nothing"
	if title != nil && strings.TrimSpace(*title) != "" {
		got = strconv.Quote(*title)
	}
	var key moduleKey
	ok := false
	if title != nil {
		key, _, ok = parseModuleTitle(*title)
	}
	if !ok {
		missing = append(missing,
			`title must have the form "<repo>/<module> rev<N>" (N a decimal >= 1), got `+got,
			"tags must contain the repo and the module named by the title")
	} else {
		for _, name := range slices.Compact([]string{key.repo, key.module}) {
			if !slices.Contains(tags, name) {
				missing = append(missing, "missing tag "+strconv.Quote(name))
			}
		}
	}
	if !hasBaselineLine(body) {
		missing = append(missing, `body must carry a line "baseline @<commit> <YYYY-MM-DD>"`)
	}
	if len(missing) == 0 {
		return nil
	}
	return errf(api.ErrMemBadInput, "", "doc.module-map convention: %s", strings.Join(missing, "; "))
}

// rankRevisions sets every candidate's anchor and revRank. Of the module maps
// sharing a key, the latest updated_at is the current revision; each of them
// takes the current one's score as its anchor and its own place by age as its
// revRank, so a key's revisions sit together, newest first, whatever their bm25.
// The values are fixed over the whole set, so every page is cut from one order.
func rankRevisions(all []scoredCand) {
	groups := map[moduleKey][]int{}
	for i := range all {
		all[i].anchor, all[i].revRank = all[i].score, 0
		if all[i].typ != moduleMapType {
			continue
		}
		if key, _, ok := parseModuleTitle(all[i].title); ok {
			groups[key] = append(groups[key], i)
		}
	}
	for _, idx := range groups {
		slices.SortFunc(idx, func(x, y int) int {
			a, b := all[x], all[y]
			if c := b.updated.Compare(a.updated); c != 0 {
				return c
			}
			return strings.Compare(a.id, b.id)
		})
		anchor := all[idx[0]].score
		for r, i := range idx {
			all[i].anchor, all[i].revRank = anchor, r
		}
	}
}
