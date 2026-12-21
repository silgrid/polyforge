package core

// project_settings_test.go: stored project settings — defaults, CAS writes,
// validation, and omission from project lists.

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestProjectSettingsDefaultsAndCAS(t *testing.T) {
	env := newEnv(t)
	if p, err := env.Admin.GetProject("alpha"); err != nil || string(p.Settings) != "{}" || p.SettingsRev != 0 {
		t.Fatalf("new project settings = %s rev %d (%v), want {} rev 0", p.Settings, p.SettingsRev, err)
	}
	got, err := env.Admin.PutProjectSettings("alpha", ProjectSettingsRequest{Settings: json.RawMessage(`{"models": {"default": ["pi:glm"]}}`)})
	if err != nil || string(got.Settings) != `{"models":{"default":["pi:glm"]}}` || got.SettingsRev != 1 {
		t.Fatalf("after put settings = %s rev %d (%v)", got.Settings, got.SettingsRev, err)
	}
	if _, err := env.Admin.PutProjectSettings("alpha", ProjectSettingsRequest{Settings: json.RawMessage(`{}`), ExpectedRev: 0}); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("stale expected_rev: %v, want CORE-409", err)
	}
	if stored, err := env.Admin.GetProject("alpha"); err != nil || string(stored.Settings) != string(got.Settings) || stored.SettingsRev != 1 {
		t.Fatalf("refused write changed the project: %+v %v", stored, err)
	}
	for _, tc := range []struct{ raw, code string }{
		{`{`, api.ErrCoreBadInput}, {`null`, api.ErrCoreBadInput}, {`[]`, api.ErrCoreBadInput}, {`"x"`, api.ErrCoreBadInput},
		{`{"x":"` + strings.Repeat("a", MaxProjectSettingsBytes) + `"}`, api.ErrCoreTooLarge},
	} {
		if _, err := env.Admin.PutProjectSettings("alpha", ProjectSettingsRequest{Settings: json.RawMessage(tc.raw), ExpectedRev: 1}); !IsCode(err, tc.code) {
			t.Fatalf("settings %s: %v, want %s", tc.raw[:min(len(tc.raw), 8)], err, tc.code)
		}
	}
	atBound := json.RawMessage(`{"x":"` + strings.Repeat("a", MaxProjectSettingsBytes-8) + `"}`)
	if _, err := env.Admin.PutProjectSettings("alpha", ProjectSettingsRequest{Settings: atBound, ExpectedRev: 1}); err != nil {
		t.Fatalf("settings at the size bound: %v", err)
	}
	items, _, err := env.Admin.ListProjects(false, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.Settings != nil {
			t.Fatalf("project list returned settings for %s: %s", item.Name, item.Settings)
		}
	}
	if _, err := env.Admin.PutProjectSettings("missing", ProjectSettingsRequest{Settings: json.RawMessage(`{}`)}); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("missing project: %v, want CORE-404", err)
	}
	const writers = 8
	errs := make(chan error, writers)
	for i := 0; i < writers; i++ {
		go func(i int) {
			_, err := env.Admin.PutProjectSettings("alpha", ProjectSettingsRequest{
				Settings:    json.RawMessage(`{"writer":` + strconv.Itoa(i) + `}`),
				ExpectedRev: 2,
			})
			errs <- err
		}(i)
	}
	ok, conflicts := 0, 0
	for i := 0; i < writers; i++ {
		switch err := <-errs; {
		case err == nil:
			ok++
		case IsCode(err, api.ErrCoreConflict):
			conflicts++
		default:
			t.Fatalf("concurrent write: %v", err)
		}
	}
	if ok != 1 || conflicts != writers-1 {
		t.Fatalf("concurrent CAS: %d succeeded, %d conflicted", ok, conflicts)
	}
	if after, err := env.Admin.GetProject("alpha"); err != nil || after.SettingsRev != 3 || !strings.Contains(string(after.Settings), `"writer":`) {
		t.Fatalf("after concurrent CAS: %+v %v", after, err)
	}
}
