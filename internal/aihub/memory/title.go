package memory

import (
	"strings"
	"unicode/utf8"
)

const titleMaxRunes = 80

func rowTitle(explicit *string, body string) *string {
	if explicit != nil && strings.TrimSpace(*explicit) != "" {
		return explicit
	}
	return deriveTitle(body)
}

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
				case n+1 == len(t):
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

func isRuleLine(t string) bool {
	s := strings.ReplaceAll(t, " ", "")
	if len(s) < 3 {
		return false
	}
	return strings.ContainsRune("-*_=", rune(s[0])) && strings.Trim(s, s[:1]) == ""
}
