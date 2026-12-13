package test

import "testing"

func w222Env(id string) map[string]any {
	return map[string]any{"do": "envelope", "id": id, "outcome": "completed"}
}

// w222Steps answers the spawn journal's entries of one step, in order.
func w222Steps(t *testing.T, capDir, step string) []map[string]any {
	var out []map[string]any
	for _, e := range w159SpawnJournal(t, capDir) {
		if e["step_id"] == step {
			out = append(out, e)
		}
	}
	return out
}
