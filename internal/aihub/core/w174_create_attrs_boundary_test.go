package core

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestCreateRefusesTopLevelDottedAttrKeys(t *testing.T) {
	env := newEnv(t)

	_, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "flat split marker", Reporter: env.UserID,
		Attrs: map[string]any{"split.origin": "wi_O"},
	})
	if !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("a flat dotted attrs key not refused CORE-400: %v", err)
	}
	if got := err.Error(); !strings.Contains(got, `"split.origin"`) ||
		!strings.Contains(got, `{"split":{"origin":<value>}}`) {
		t.Fatalf("the refusal must name the key and the nested form it names: %v", err)
	}

	_, _, err = env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "several flat keys", Reporter: env.UserID,
		Attrs: map[string]any{"split.unit": "u", "split.origin": "o", "deploy.env": "prod"},
	})
	if !IsCode(err, api.ErrCoreBadInput) || !strings.Contains(err.Error(), `"deploy.env"`) {
		t.Fatalf("the refusal is not deterministic on the first sorted key: %v", err)
	}

	for _, attrs := range []map[string]any{
		{"split": map[string]any{"origin": "wi_O", "unit": "bg-ui"}},
		{"split": map[string]any{"origin": map[string]any{"deep": true}}},
		{"team": "x"},
	} {
		if _, _, err := env.WIs.CreateIdempotent(CreateRequest{
			Project: "alpha", Goal: "accepted shape", Reporter: env.UserID,
			Attrs: attrs,
		}); err != nil {
			t.Fatalf("a create with %v refused: %v", attrs, err)
		}
	}
}
