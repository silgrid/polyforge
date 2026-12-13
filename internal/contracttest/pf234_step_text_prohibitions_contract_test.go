package test

import (
	"regexp"
	"strings"
	"testing"
)

// pf234ProhibitionRe is the ticket's counting rule (owner ruling Q3): the
// never / do-not forms, case-insensitively, plus the Chinese forms.
var pf234ProhibitionRe = regexp.MustCompile(`(?i)\b(?:never|do not|don't)\b|不要|不得`)

// pf234Guard is one allowed prohibition: the sentence that carries it
// (whitespace-flattened) and the positive goal that must sit in the same
// paragraph beside it.
type pf234Guard struct {
	sentence string
	goal     string
}

// pf234Allow is the allowlist. #234 rephrased every prohibition in both
// files into a positive sentence, so it is empty; a future hard guard
// that genuinely cannot be stated positively is added here with its goal.
var pf234Allow = []pf234Guard{}

// pf234StepHeaderWords is the step header's pre-change `wc -w` count at
// da82f499; the file stays strictly below it (AC2's decrease).
const pf234StepHeaderWords = 1752

// pf234Sentences splits a whitespace-flattened paragraph at sentence ends;
// a trailing fragment without one stays its own sentence. The Chinese
// full stop is multi-byte, so the scan compares bytes to its full form
// rather than to a rune literal in a byte switch.
func pf234Sentences(flat string) []string {
	var out []string
	start := 0
	for i := 0; i < len(flat); i++ {
		end := 0
		switch {
		case flat[i] == '.' || flat[i] == '!' || flat[i] == '?':
			end = i + 1
		case strings.HasPrefix(flat[i:], "。"):
			end = i + len("。")
		default:
			continue
		}
		if end < len(flat) && flat[end] != ' ' {
			continue
		}
		if s := strings.TrimSpace(flat[start:end]); s != "" {
			out = append(out, s)
		}
		start = end
		i = end - 1
	}
	if s := strings.TrimSpace(flat[start:]); s != "" {
		out = append(out, s)
	}
	return out
}

// pf234Violations answers, per paragraph, each sentence that carries a
// prohibition with no allowlist entry whose goal is present in that same
// paragraph.
func pf234Violations(paragraphs []string, allow []pf234Guard) []string {
	var out []string
	for _, para := range paragraphs {
		flat := strings.Join(strings.Fields(para), " ")
		for _, sentence := range pf234Sentences(flat) {
			if !pf234ProhibitionRe.MatchString(sentence) {
				continue
			}
			allowed := false
			for _, g := range allow {
				if sentence == g.sentence && strings.Contains(flat, g.goal) {
					allowed = true
					break
				}
			}
			if !allowed {
				out = append(out, sentence)
			}
		}
	}
	return out
}

func TestStepTextProhibitionsAllowlisted(t *testing.T) {
	body := w68Raw(t, "workflows/_shared/step-header.md")
	if words := len(strings.Fields(body)); words >= pf234StepHeaderWords {
		t.Errorf("step header has %d words, want fewer than %d", words, pf234StepHeaderWords)
	}
	for _, bad := range pf234Violations(strings.Split(body, "\n\n"), pf234Allow) {
		t.Errorf("unallowlisted prohibition: %q", bad)
	}
}

// TestStepTextProhibitionsCounterexample pins the scanner's coverage
// with fixtures, so a silently loosened rule fails here: a bare English
// and a bare Chinese prohibition are caught, an allowlisted one with its
// goal in the same paragraph passes, and the same guard without its goal
// is caught again.
func TestStepTextProhibitionsCounterexample(t *testing.T) {
	if got := pf234Violations([]string{"Never push to the default branch."}, nil); len(got) != 1 {
		t.Fatalf("the scanner misses a bare English prohibition: %v", got)
	}
	if got := pf234Violations([]string{"不要使用 parallel。"}, nil); len(got) != 1 {
		t.Fatalf("the scanner misses a bare Chinese prohibition: %v", got)
	}
	guard := []pf234Guard{{sentence: "Never push to the default branch.", goal: "branch protected"}}
	if got := pf234Violations([]string{"Never push to the default branch. Keep the branch protected."}, guard); len(got) != 0 {
		t.Fatalf("an allowlisted guard with its positive goal must pass: %v", got)
	}
	if got := pf234Violations([]string{"Never push to the default branch."}, guard); len(got) != 1 {
		t.Fatalf("an allowlisted guard without its positive goal must fail: %v", got)
	}
}
