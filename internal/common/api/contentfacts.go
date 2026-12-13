package api

import (
	"regexp"
	"strings"
)

var (
	acceptanceHeading = regexp.MustCompile(`(?i)^##\s+(?:acceptance\b|验收)`)
	acceptanceItem    = regexp.MustCompile(`^ ?(?:[-*+]|[0-9]+[.)])\s+(.*)$`)
	analysisHeading   = regexp.MustCompile(`(?i)^##\s+(?:analysis\b|分析)`)
	unconfirmedMarker = regexp.MustCompile(`^<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->`)
)

// Summary rows omit the body. These facts must match the checks on full items.
func ContentFactsOf(content string) ContentFacts {
	lines := strings.Split(content, "\n")
	facts := ContentFacts{Acceptance: hasAcceptance(lines)}
	inAnalysis := false
	for _, line := range lines {
		text := strings.TrimSpace(line)
		if !inAnalysis {
			inAnalysis = analysisHeading.MatchString(text)
			continue
		}
		if endsSection(text) {
			break
		}
		if text != "" {
			facts.Analysis = true
			if unconfirmedMarker.MatchString(text) {
				facts.AnalysisUnconfirmed = true
				break
			}
		}
	}
	return facts
}

// Only acceptance lists ignore fenced examples. Analysis uses literal section boundaries.
func hasAcceptance(lines []string) bool {
	inSection, fenced := false, false
	for _, line := range lines {
		text := strings.TrimSpace(line)
		if strings.HasPrefix(text, "```") || strings.HasPrefix(text, "~~~") {
			fenced = !fenced
			continue
		}
		if fenced {
			continue
		}
		if !inSection {
			inSection = acceptanceHeading.MatchString(text)
			continue
		}
		if endsSection(text) {
			break
		}
		if acceptanceItem.MatchString(strings.TrimRight(line, " \t\r")) {
			return true
		}
	}
	return false
}

func endsSection(text string) bool {
	return strings.HasPrefix(text, "# ") || strings.HasPrefix(text, "## ")
}
