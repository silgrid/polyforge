package jira

import "strings"

// Body is an issue's description: Text line by line, then Label as a link to URL.
type Body struct{ Text, Label, URL string }

// Doc is the body in Atlassian's document format.
func (b Body) Doc() map[string]any {
	var lines []any
	if b.Text != "" {
		for line := range strings.SplitSeq(b.Text, "\n") {
			lines = append(lines, paragraph(line))
		}
	}
	lines = append(lines, paragraph(b.Label, map[string]any{"type": "link", "attrs": map[string]string{"href": b.URL}}))
	return map[string]any{"type": "doc", "version": 1, "content": lines}
}

// Jira refuses a text node without text.
func paragraph(text string, marks ...any) map[string]any {
	content := []any{}
	if text != "" {
		node := map[string]any{"type": "text", "text": text}
		if len(marks) > 0 {
			node["marks"] = marks
		}
		content = append(content, node)
	}
	return map[string]any{"type": "paragraph", "content": content}
}
