package jira

import "strings"

// Body is an issue's description: Text line by line, then Label as a link to URL.
type Body struct{ Text, Label, URL string }

// Doc is the body in Atlassian's document format.
func (b Body) Doc() map[string]any {
	var lines []any
	if b.Text != "" {
		lines = paragraphs(b.Text)
	}
	return doc(append(lines, paragraph(b.Label, map[string]any{"type": "link", "attrs": map[string]string{"href": b.URL}})))
}

func doc(content []any) map[string]any {
	return map[string]any{"type": "doc", "version": 1, "content": content}
}

func paragraphs(text string) (out []any) {
	for line := range strings.SplitSeq(text, "\n") {
		out = append(out, paragraph(line))
	}
	return out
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
