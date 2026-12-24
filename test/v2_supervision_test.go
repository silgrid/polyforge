// carries: packages/session/src/supervise/*, packages/session/src/service/watch.ts, packages/execution/src/guard/*, apps/station/src/services.ts

package test

func healthyTail() []map[string]any {
	return []map[string]any{{"do": "envelope", "id": "review", "outcome": "completed"}}
}

func plan(first []map[string]any) []map[string]any {
	return append(first, healthyTail()...)
}
