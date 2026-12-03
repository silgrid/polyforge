// Package harness is the conformance oracle's copy of the model-candidate
// parse (internal/common/harness/harness.go ParseCandidate at dev.28):
// `<harness>:<model>[:<effort>]`, the shape execution.json's step
// "candidate" field and the status face's "candidate" carry.
package harness

import (
	"fmt"
	"strings"
)

// The closed harness set.
const (
	Pi     = "pi"
	Claude = "claude"
)

// Efforts is the closed thinking-effort set.
var Efforts = []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}

var harnessEfforts = map[string][]string{
	Pi:     Efforts,
	Claude: {"low", "medium", "high", "xhigh", "max"},
}

// Candidate is one parsed model candidate.
type Candidate struct {
	Harness string
	Model   string
	Effort  string
}

// PrefixHint is the shape every refusal of an unprefixed candidate names.
const PrefixHint = "pi:… or claude:…"

func valid(name string) bool { return name == Pi || name == Claude }

func validEffort(e string) bool {
	for _, x := range Efforts {
		if x == e {
			return true
		}
	}
	return false
}

func accepts(h, e string) bool {
	for _, x := range harnessEfforts[h] {
		if x == e {
			return true
		}
	}
	return false
}

// ParseCandidate parses one `<harness>:<model>[:<effort>]` candidate (the
// dev.28 rules: the harness is split off at the first ":", only a last
// ":" segment of the effort set is the effort).
func ParseCandidate(s string) (Candidate, error) {
	raw := strings.TrimSpace(s)
	h, m, ok := strings.Cut(raw, ":")
	if !ok {
		return Candidate{}, fmt.Errorf("%q needs a harness prefix (%s)", raw, PrefixHint)
	}
	h, m = strings.TrimSpace(h), strings.TrimSpace(m)
	if !valid(h) {
		return Candidate{}, fmt.Errorf("%q has an unknown harness prefix %q (want %s)", raw, h, PrefixHint)
	}
	effort := ""
	if i := strings.LastIndex(m, ":"); i >= 0 {
		if e := strings.TrimSpace(m[i+1:]); validEffort(e) {
			effort, m = e, strings.TrimSpace(m[:i])
		}
	}
	if m == "" {
		return Candidate{}, fmt.Errorf("%q names no model after the harness prefix (want %s)", raw, PrefixHint)
	}
	if effort != "" {
		if i := strings.LastIndex(m, ":"); i >= 0 && validEffort(strings.TrimSpace(m[i+1:])) {
			return Candidate{}, fmt.Errorf("%q names two efforts (%q and %q); give one: <harness>:<model>[:<effort>]", raw, strings.TrimSpace(m[i+1:]), effort)
		}
		if !accepts(h, effort) {
			return Candidate{}, fmt.Errorf("%q: effort %q is not accepted by %s (it accepts %s)", raw, effort, h, strings.Join(harnessEfforts[h], "|"))
		}
	}
	return Candidate{Harness: h, Model: m, Effort: effort}, nil
}
