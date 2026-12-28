package api

import (
	"regexp"
	"strings"
)

var (
	acceptanceHeading = regexp.MustCompile(`(?i)^##\s+(?:acceptance\b|验收)`)
	acceptanceItem    = regexp.MustCompile(`^ ?(?:[-*+]|[0-9]+[.)])\s+(.*)$`)
	analysisHeading   = regexp.MustCompile(`(?i)^##\s+(?:analysis\b|分析)`)
)

// Must match the checks on full items (contentFactsOf in packages/execution).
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
			break
		}
	}
	return facts
}

// Only the acceptance list skips fenced examples; the analysis section deliberately does not.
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
