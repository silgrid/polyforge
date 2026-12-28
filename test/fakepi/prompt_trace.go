package main

// The prompt facts both personas journal. Paths and stamps make the text differ between runs, so prompts are compared by their
// level-1 headings; the digest is for use within one run.

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

func promptDigest(prompt string) string {
	sum := sha256.Sum256([]byte(prompt))
	return hex.EncodeToString(sum[:])
}

func promptHeadings(prompt string) []string {
	out := []string{}
	fenced := false
	for _, line := range strings.Split(prompt, "\n") {
		if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
			fenced = !fenced
			continue
		}
		if !fenced && strings.HasPrefix(line, "# ") {
			out = append(out, strings.TrimSpace(line))
		}
	}
	return out
}
