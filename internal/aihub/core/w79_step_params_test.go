package core

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestStepParamsReservedAtCreate(t *testing.T) {
	env := newEnv(t)
	// Top level only: nested under another key it is business data. An explicit
	// null counts as setting it.
	if _, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "planted params", Reporter: env.UserID,
		Attrs: map[string]any{"step_params": map[string]any{"build": map[string]any{"image": "reg/x:1"}}},
	}); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "EXECUTION_STATE_REJECTED" {
		t.Fatalf("a planted step_params not rejected: %v", err)
	}
	if _, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "planted null", Reporter: env.UserID,
		Attrs: map[string]any{api.StepParamsKey: nil},
	}); !IsCode(err, api.ErrCoreBadInput) || ErrorReason(err) != "EXECUTION_STATE_REJECTED" {
		t.Fatalf("an explicit null step_params not rejected: %v", err)
	}
	if _, _, err := env.WIs.CreateIdempotent(CreateRequest{
		Project: "alpha", Goal: "free attrs", Reporter: env.UserID,
		Attrs: map[string]any{"custom": map[string]any{"step_params": "y"}},
	}); err != nil {
		t.Fatalf("a nested step_params is business data: %v", err)
	}
}
