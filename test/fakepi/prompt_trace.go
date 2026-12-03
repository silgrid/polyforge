package main

// prompt_trace.go: the prompt facts fakepi and the claude persona journal
// for every prompt they are handed (polyforge#286 R11) — a trace an engine
// under test is compared on without its prompt text being byte-equal
// (paths and stamps differ): the sha256 within one run, the level-1
// headings (the prompt's fixed parts, in order) across implementations.

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// promptDigest answers the hex sha256 of a prompt.
func promptDigest(prompt string) string {
	sum := sha256.Sum256([]byte(prompt))
	return hex.EncodeToString(sum[:])
}

// promptHeadings answers a prompt's level-1 markdown headings in order,
// fenced blocks skipped (never nil: an empty list).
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
