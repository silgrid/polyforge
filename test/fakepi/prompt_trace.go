package main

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
