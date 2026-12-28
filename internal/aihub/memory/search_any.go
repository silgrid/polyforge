package memory

// The ranked any-term mode (match=any). ANDing every token answers nothing for a
// long query such as the daemon's claim-time recall, a work item's goal and
// content; this ORs the distinct informative terms and lets bm25 put the
// memories sharing the most and rarest first.

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// MatchAll, the default: every token must match.
	MatchAll = "all"
	// MatchAny is the ranked any-term mode (SearchAny).
	MatchAny = "any"

	maxAnyTerms = 32
	// minAnyTermRunes: the trigram index cannot answer a shorter token.
	minAnyTermRunes = 3
	// maxAnyTermRunes drops longer non-CJK words (hashes, base64, URLs): they
	// would win the longest-first cap while almost never recurring verbatim.
	maxAnyTermRunes = 40
	// cjkShingleRunes is the shortest piece FTS5 trigram can MATCH.
	cjkShingleRunes = 3
	// At most max(floor, perHit×limit) candidates are examined, in bm25 order.
	// An OR of many terms can match a large share of the table, and every
	// candidate costs an entry load.
	// paging to the end: its candidate set is the exact match set.)
	anyCandidateFloor   = 100
	anyCandidatesPerHit = 10
)

// anyStopwords are too common to carry signal in a task description. Shorter
// words are dropped by minAnyTermRunes already.
var anyStopwords = func() map[string]bool {
	m := map[string]bool{}
	for _, w := range strings.Fields(`
		the and for are but not you all any can had her was one our out has
		have him his how its may new now old see two way who did get got let
		say she too use via yes yet off own per than that this these those
		with from into onto over under then them they their there here what
		when where which while whom whose why will would shall should could
		must might been being were does doing done each every some such only
		also just very more most much many other another same both either
		neither about above below after before again against between during
		through until upon within without because since though although
		unless whether like make made need needs needed want wants able
		etc
		http https www com org net html htm png jpg svg json yaml yml
		todo fixme nbsp quot amp
	`) {
		m[w] = true
	}
	return m
}()

// cjkParticles are Chinese function characters with little topic signal. 中 上 下
// 对 将 一 等 are left out on purpose: they carry real terms (上下文, 下载中, 对账,
// 一致性, 等待). cjkFunctionWords are filler words whose runes are not particles
// alone (进 in 进程 is content; 进行 is filler).
// content; 进行 is filler). See cjkParticleMask.
var cjkParticles = func() map[rune]bool {
	m := map[rune]bool{}
	for _, r := range "的了是在和与及或为把被从到也都就而这那之其" {
		m[r] = true
	}
	return m
}()

var cjkFunctionWords = [][]rune{
	[]rune("一个"), []rune("进行"), []rune("以及"), []rune("这个"), []rune("那个"),
	[]rune("可以"), []rune("如果"), []rune("因为"), []rune("所以"), []rune("但是"),
	[]rune("已经"), []rune("没有"), []rune("需要"), []rune("通过"), []rune("关于"),
	[]rune("等等"), []rune("一下"), []rune("一些"),
}

// cjkParticleMask marks each rune that is a particle or part of a function word.
// A shingle with ≥2 marked runes of its 3 is dropped: it would match nearly every
// Chinese memory. One marked rune is kept (的重试 still pins 重试), or short
// clauses would be left with nothing. A run the filter would empty keeps its
// shingles: some recall beats none.
func cjkParticleMask(rs []rune) []bool {
	mask := make([]bool, len(rs))
	for i, r := range rs {
		mask[i] = cjkParticles[r]
	}
	for _, w := range cjkFunctionWords {
		for i := 0; i+len(w) <= len(rs); i++ {
			if string(rs[i:i+len(w)]) == string(w) {
				for j := range w {
					mask[i+j] = true
				}
			}
		}
	}
	return mask
}

// isCJK reports a script written without spaces between words: such a run is a
// clause, so anyTerms shingles it.
func isCJK(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// isWordRune includes combining marks: Indic vowel signs are marks, and splitting
// on them would cut a word into pieces under 3 runes.
func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsMark(r) || r == '_'
}

// anyTerms cuts the lowercased query into runs of word runes, split where the
// script switches between CJK and non-CJK. A non-CJK run is one word. A CJK run
// becomes its overlapping 3-rune shingles ("重试阶梯" → 重试阶, 试阶梯), the pieces
// the trigram index can match.
//
// The cap interleaves words (longest first) and shingles (round-robin across the
// runs), so neither script starves the other. Terms are word runes only: no FTS5
// operator can get into one.
func anyTerms(q string) []string {
	type run struct {
		rs  []rune
		cjk bool
	}
	var runs []run
	var cur []rune
	curCJK := false
	flush := func() {
		if len(cur) > 0 {
			runs = append(runs, run{cur, curCJK})
		}
		cur = nil
	}
	for _, r := range strings.ToLower(q) {
		if !isWordRune(r) {
			flush()
			continue
		}
		if unicode.IsMark(r) && len(cur) > 0 {
			cur = append(cur, r)
			continue
		}
		c := isCJK(r)
		if len(cur) > 0 && c != curCJK {
			flush()
		}
		curCJK = c
		cur = append(cur, r)
	}
	flush()

	seen := map[string]bool{}
	var words []string
	var shingleRuns [][]string
	for _, rn := range runs {
		if rn.cjk {
			var all, kept []string
			mask := cjkParticleMask(rn.rs)
			for i := 0; i+cjkShingleRunes <= len(rn.rs); i++ {
				t := string(rn.rs[i : i+cjkShingleRunes])
				all = append(all, t)
				marked := 0
				for _, m := range mask[i : i+cjkShingleRunes] {
					if m {
						marked++
					}
				}
				if marked < 2 {
					kept = append(kept, t)
				}
			}
			if len(kept) == 0 {
				kept = all
			}
			var sh []string
			for _, t := range kept {
				if !seen[t] {
					seen[t] = true
					sh = append(sh, t)
				}
			}
			if len(sh) > 0 {
				shingleRuns = append(shingleRuns, sh)
			}
			continue
		}
		t := strings.Trim(string(rn.rs), "_")
		n := utf8.RuneCountInString(t)
		if n < minAnyTermRunes || n > maxAnyTermRunes || anyStopwords[t] || seen[t] {
			continue
		}
		seen[t] = true
		words = append(words, t)
	}
	sort.SliceStable(words, func(i, j int) bool {
		return utf8.RuneCountInString(words[i]) > utf8.RuneCountInString(words[j])
	})
	var shingles []string
	for i := 0; ; i++ {
		added := false
		for _, sh := range shingleRuns {
			if i < len(sh) {
				shingles = append(shingles, sh[i])
				added = true
			}
		}
		if !added {
			break
		}
	}
	var terms []string
	for wi, si := 0, 0; len(terms) < maxAnyTerms && (wi < len(words) || si < len(shingles)); {
		if wi < len(words) {
			terms = append(terms, words[wi])
			wi++
		}
		if len(terms) < maxAnyTerms && si < len(shingles) {
			terms = append(terms, shingles[si])
			si++
		}
	}
	return terms
}

// SearchAny matches a memory containing at least one of q's terms, in
// freshness-weighted bm25 order. The rank is over 3-rune pieces, so a short term
// also matches inside longer words ("fix" in "prefix"). A q with no usable term
// answers no hits, not an error.
func (s *Store) SearchAny(q string, memType string, tags []string, limit int, allowed func(*Entry) bool) ([]Entry, error) {
	return s.SearchMode(MatchAny, nil, q, memType, "", tags, limit, allowed)
}

// searchAny expects q and the limit validated by SearchMode.
func (s *Store) searchAny(q string, f searchFilter) ([]Entry, error) {
	terms := anyTerms(q)
	if len(terms) == 0 {
		return []Entry{}, nil
	}
	maxCands := anyCandidatesPerHit * f.limit
	if maxCands < anyCandidateFloor {
		maxCands = anyCandidateFloor
	}
	return s.collect(ftsJoin(terms, " OR "), nil, maxCands, f)
}
