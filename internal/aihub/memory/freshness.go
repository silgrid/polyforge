package memory

// Multiplicative: bm25's absolute scale varies with corpus size and query length. bm25 is negative = better.

import (
	"math"
	"strings"
	"time"
)

const freshnessBoost = 0.5

var typeStability = []struct {
	family string
	days   float64
}{
	{"rule", 0},
	{"doc.design", 0},
	{"doc.decision", 0},
	{"doc", 180},
	{"experience", 90},
	{"fact", 180},
	{"methodology", 180},
}

const defaultStabilityDays = 90

func stabilityDays(typ string) float64 {
	for _, ts := range typeStability {
		if typ == ts.family || strings.HasPrefix(typ, ts.family+".") {
			return ts.days
		}
	}
	return defaultStabilityDays
}

func parseUpdatedAt(s string) time.Time {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}
	}
	return t
}

func freshness(typ string, updated, now time.Time) float64 {
	days := stabilityDays(typ)
	if days == 0 {
		return 1
	}
	if updated.IsZero() {
		return 0
	}
	age := max(0, now.Sub(updated).Hours()/24)
	return math.Exp(-age / days)
}
