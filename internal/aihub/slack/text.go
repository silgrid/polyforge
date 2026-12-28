package slack

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	quoteMax = 2800
	cutNote  = "\n全文在 Polyforge"
)

var (
	escaper   = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	unescaper = strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">")
)

func Escape(text string) string { return escaper.Replace(text) }

func Bold(text string) string { return "*" + Escape(text) + "*" }

// Quote escapes text and sets it off line by line; a long one is cut to fit one Section.
func Quote(text string) string {
	quoted := ">" + strings.ReplaceAll(Escape(text), "\n", "\n>")
	if utf8.RuneCountInString(quoted) <= quoteMax {
		return quoted
	}
	quoted = string([]rune(quoted)[:quoteMax])
	if at := strings.LastIndexByte(quoted, '&'); at > strings.LastIndexByte(quoted, ';') {
		quoted = quoted[:at]
	}
	return quoted + cutNote
}

func Section(mrkdwn string) map[string]any {
	return map[string]any{"type": "section", "text": map[string]string{"type": "mrkdwn", "text": mrkdwn}}
}

type node struct {
	Type     string          `json:"type"`
	Text     string          `json:"text"`
	URL      string          `json:"url"`
	Name     string          `json:"name"`
	Unicode  string          `json:"unicode"`
	Style    json.RawMessage `json:"style"`
	Indent   int             `json:"indent"`
	Offset   int             `json:"offset"`
	Elements []node          `json:"elements"`
}

// typedText is what the person typed, read off the event's blocks. Anything it does not know, a mention say, falls back
// to the event's own text, which leaves nothing out.
func typedText(blocks json.RawMessage, text string) string {
	var roots []node
	if json.Unmarshal(blocks, &roots) == nil && len(roots) > 0 {
		if out, ok := joinLines(roots, plain); ok {
			return out
		}
	}
	return unescaper.Replace(text)
}

func plain(_ int, n node) (string, bool) {
	switch n.Type {
	case "rich_text":
		return joinLines(n.Elements, plain)
	case "rich_text_section":
		return inline(n.Elements)
	case "rich_text_quote":
		out, ok := inline(n.Elements)
		return "> " + strings.ReplaceAll(out, "\n", "\n> "), ok
	case "rich_text_preformatted":
		out, ok := inline(n.Elements)
		return "```\n" + out + "\n```", ok
	case "rich_text_list":
		return joinLines(n.Elements, func(i int, item node) (string, bool) {
			mark := "- "
			if string(n.Style) == `"ordered"` {
				mark = strconv.Itoa(n.Offset+i+1) + ". "
			}
			out, ok := plain(i, item)
			return strings.Repeat("  ", n.Indent) + mark + out, ok
		})
	}
	return "", false
}

func joinLines(nodes []node, one func(int, node) (string, bool)) (string, bool) {
	var parts []string
	for i, n := range nodes {
		out, ok := one(i, n)
		if !ok {
			return "", false
		}
		parts = append(parts, strings.TrimSuffix(out, "\n"))
	}
	return strings.Join(parts, "\n"), true
}

func inline(nodes []node) (string, bool) {
	var out strings.Builder
	for _, n := range nodes {
		switch n.Type {
		case "text":
			out.WriteString(n.Text)
		case "emoji":
			out.WriteString(emoji(n))
		case "link":
			_, address, _ := strings.Cut(n.URL, ":")
			switch n.Text {
			case "":
				out.WriteString(n.URL)
			case n.URL, strings.TrimPrefix(address, "//"):
				out.WriteString(n.Text)
			default:
				out.WriteString(n.Text + " " + n.URL)
			}
		default:
			return "", false
		}
	}
	return out.String(), true
}

func emoji(n node) string {
	var out strings.Builder
	for hex := range strings.SplitSeq(n.Unicode, "-") {
		point, err := strconv.ParseInt(hex, 16, 32)
		if err != nil {
			return fmt.Sprintf(":%s:", n.Name)
		}
		out.WriteRune(rune(point))
	}
	return out.String()
}
