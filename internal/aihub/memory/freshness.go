package memory

// The freshness term of search ordering: the fresher of two comparable matches
// comes first, but age never buries a clearly better one.
//
//	score = rank × (1 + freshnessBoost × w)   rank: FTS5 bm25, negative = better
//	w     = exp(-age_days / stability_days)   1 for a type that never decays
//
// Multiplicative, because bm25's absolute scale varies with corpus size and
// query length. The short-token scan has no rank and orders by w alone.

import (
	"math"
	"strings"
	"time"
)

// freshnessBoost is the largest relative lift: an old match more than 1.5× as
// relevant as a fresh one always stays ahead of it.
const freshnessBoost = 0.5

// typeStability maps a type family to its stability in days (0 = never decays);
// the first entry naming the type or a dotted ancestor of it wins. Rules, designs
// and decisions stay current until redacted; reviews and audits are snapshots.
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

// parseUpdatedAt reads an RFC3339 stamp, with or without fractional seconds. One
// that does not parse answers the zero time: the oldest, and fully stale.
func parseUpdatedAt(s string) time.Time {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}
	}
	return t
}

// freshness answers w for one entry. A future updated counts as age 0, so w
// never exceeds 1.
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
