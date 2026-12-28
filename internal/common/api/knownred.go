package api

// KnownRedWaive: a maintainer lets a release go past the known red a fix ticket
// carries until Until (RFC 3339 with a zone, later than now). It counts for a
// release only; the red stays known.
type KnownRedWaive struct {
	Reason string `json:"reason"`
	Until  string `json:"until"`
}
