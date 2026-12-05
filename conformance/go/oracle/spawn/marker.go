// Package spawn is the conformance oracle's copy of the owner-message
// marker (internal/common/spawn/messenger.go at dev.28): the text a
// relayed owner message carries on its own trailing line, which a test
// finds in the prompt the step agent received.
package spawn

// MessageMarker answers the marker of the owner message keyed key.
func MessageMarker(key string) string { return "[pf-msg:" + key + "]" }
