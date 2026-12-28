package memory

// The row title. A memory written without one gets a title derived from its body,
// so recall listings label every entry. A derived title lives on the row only:
// the stored document's frontmatter keeps the title as requested.

import (
	"strings"
	"unicode/utf8"
)

// titleMaxRunes includes the trailing "…".
const titleMaxRunes = 80

// rowTitle answers the explicit title, verbatim, when it has non-space content,
// else the derived one (nil when the body has no usable line).
func rowTitle(explicit *string, body string) *string {
	if explicit != nil && strings.TrimSpace(*explicit) != "" {
		return explicit
	}
	return deriveTitle(body)
}

// deriveTitle answers the body's first line with text, its markdown markers
// stripped, cut to titleMaxRunes.
func deriveTitle(body string) *string {
	for _, line := range strings.Split(body, "\n") {
		t := stripLineMarkers(line)
		if t == "" || strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") || isRuleLine(t) {
			continue
		}
		if utf8.RuneCountInString(t) > titleMaxRunes {
			rs := []rune(t)
			t = strings.TrimSpace(string(rs[:titleMaxRunes-1])) + "…"
		}
		return &t
	}
	return nil
}

// stripLineMarkers removes a line's leading block markers ("> - # x" → "x").
func stripLineMarkers(line string) string {
	t := strings.TrimSpace(line)
	for {
		prev := t
		switch {
		case strings.HasPrefix(t, "#"):
			n := len(t) - len(strings.TrimLeft(t, "#"))
			if n == len(t) || t[n] == ' ' || t[n] == '\t' {
				t = t[n:]
			}
		case strings.HasPrefix(t, ">"):
			t = t[1:]
		case t == "-" || t == "*" || t == "+" || t == "[ ]" || t == "[x]" || t == "[X]":
			t = ""
		case len(t) >= 2 && strings.ContainsRune("-*+", rune(t[0])) && (t[1] == ' ' || t[1] == '\t'):
			t = t[2:]
		case strings.HasPrefix(t, "[ ] ") || strings.HasPrefix(t, "[x] ") || strings.HasPrefix(t, "[X] "):
			t = t[4:]
		default:
			n := len(t) - len(strings.TrimLeft(t, "0123456789"))
			if n > 0 && n <= 9 && n < len(t) && (t[n] == '.' || t[n] == ')') {
				switch {
				case n+1 == len(t): // a bare marker ("1.")
					t = ""
				case t[n+1] == ' ' || t[n+1] == '\t':
					t = t[n+2:]
				}
			}
		}
		t = strings.TrimSpace(t)
		if t == prev {
			return t
		}
	}
}

// isRuleLine reports a thematic break or setext underline.
func isRuleLine(t string) bool {
	s := strings.ReplaceAll(t, " ", "")
	if len(s) < 3 {
		return false
	}
	return strings.ContainsRune("-*_=", rune(s[0])) && strings.Trim(s, s[:1]) == ""
}
