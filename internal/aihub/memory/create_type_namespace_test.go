package memory

import (
	"strings"
	"testing"
)

func TestCreateRejectsInventedTypeNamespace(t *testing.T) {
	e := newEnv(t)

	for _, typ := range []string{"polyforge-learnings", "code-learnings"} {
		entry, err := e.store.Create(CreateRequest{
			Project: "alpha", Type: typ,
			Visibility: "project", Content: "body of a drifted memory",
		}, e.user)
		if err == nil {
			t.Fatalf("type %q: Create accepted an invented top-level kind (stored entry %s); want a loud MEM-400 rejection naming the valid kinds",
				typ, entry.ID)
		}
		apiErr, ok := err.(*APIError)
		if !ok {
			t.Fatalf("type %q: error %v is not a memory APIError", typ, err)
		}
		if apiErr.Code != "MEM-400" {
			t.Fatalf("type %q: error code %q, want MEM-400", typ, apiErr.Code)
		}
		msg := strings.ToLower(apiErr.Error())
		if !strings.Contains(msg, strings.ToLower(typ)) {
			t.Fatalf("type %q: rejection %q does not name the rejected type", typ, apiErr.Error())
		}
		for _, kind := range []string{"experience", "fact", "doc", "rule", "methodology"} {
			if !strings.Contains(msg, kind) {
				t.Fatalf("type %q: rejection %q does not name valid kind %q", typ, apiErr.Error(), kind)
			}
		}
	}
}

func TestCreateAcceptsValidTypeNamespaces(t *testing.T) {
	e := newEnv(t)

	for _, typ := range []string{
		"experience.wrap", "experience.debug", "fact.note",
		"doc.review", "doc.design", "doc.decision", "doc.audit",
		"rule.release", "methodology.review",
	} {
		entry, err := e.store.Create(CreateRequest{
			Project: "alpha", Type: typ,
			Visibility: "project", Content: "body",
		}, e.user)
		if err != nil {
			t.Fatalf("type %q: Create rejected a valid kind: %v", typ, err)
		}
		if entry.Type != typ {
			t.Fatalf("type %q: stored entry carries type %q", typ, entry.Type)
		}
	}
}
