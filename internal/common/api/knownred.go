package api

// KnownRedWaive is the POST /api/v1/work-items/{id}/known-red/waive body:
// a maintainer lets the release go past the known red this fix ticket
// carries until Until (RFC 3339 with a zone, later than now), for Reason.
// The waiver counts for a release only; the red stays known.
type KnownRedWaive struct {
	Reason string `json:"reason"`
	Until  string `json:"until"`
}
