package core

// carries: internal/aihub/core/wistatus.go, conformance/tables/wi-status.json, internal/common/api/types.go

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type wiStatusTable struct {
	Statuses []struct {
		Value    string `json:"value"`
		Label    string `json:"label"`
		Held     bool   `json:"held"`
		Terminal bool   `json:"terminal"`
	} `json:"statuses"`
	Transitions []struct {
		From string `json:"from"`
		To   string `json:"to"`
		Door string `json:"door"`
	} `json:"transitions"`
}

func loadWIStatusTable(t *testing.T) wiStatusTable {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "tables", "wi-status.json"))
	if err != nil {
		t.Fatal(err)
	}
	var tab wiStatusTable
	if err := json.Unmarshal(raw, &tab); err != nil {
		t.Fatal(err)
	}
	return tab
}

// The api's statuses, their order and the held and terminal sets are the
// table's.
func TestWIStatusValuesMatchTheTable(t *testing.T) {
	tab := loadWIStatusTable(t)
	if len(tab.Statuses) != len(api.Statuses) {
		t.Fatalf("table has %d statuses, api.Statuses %d", len(tab.Statuses), len(api.Statuses))
	}
	for i, s := range tab.Statuses {
		if api.Statuses[i] != s.Value {
			t.Errorf("status %d: api %q, table %q", i, api.Statuses[i], s.Value)
		}
		if !api.ValidStatus(s.Value) {
			t.Errorf("%s: not ValidStatus", s.Value)
		}
		if isHeldStatus(s.Value) != s.Held {
			t.Errorf("%s: held %v, table %v", s.Value, isHeldStatus(s.Value), s.Held)
		}
		if isTerminal(s.Value) != s.Terminal {
			t.Errorf("%s: terminal %v, table %v", s.Value, isTerminal(s.Value), s.Terminal)
		}
	}
	for _, old := range []string{"queued", "blocked", "wrapped"} {
		if api.ValidStatus(old) {
			t.Errorf("%s is still a status", old)
		}
	}
}

// Every pair of statuses (and every create) under every door: legal
// exactly when the table lists it for that door, else ILLEGAL_TRANSITION.
func TestWIStatusTransitionsMatchTheTable(t *testing.T) {
	tab := loadWIStatusTable(t)
	want := map[statusPair]string{}
	for _, tr := range tab.Transitions {
		if _, dup := want[statusPair{tr.From, tr.To}]; dup {
			t.Errorf("%s -> %s listed twice", tr.From, tr.To)
		}
		want[statusPair{tr.From, tr.To}] = tr.Door
	}
	if len(want) != len(transitions) {
		t.Errorf("table lists %d transitions, wistatus.go %d", len(want), len(transitions))
	}
	doors := []string{doorCreate, doorTransition, doorClaim, doorSessionEnd, doorAttach, doorForceEnd, doorResumeParked, doorCancel, doorWrap}
	froms := append([]string{""}, api.Statuses...)
	for _, door := range doors {
		for _, from := range froms {
			for _, to := range api.Statuses {
				err := legalTransition(door, from, to)
				legal := want[statusPair{from, to}] == door
				if legal && err != nil {
					t.Errorf("%s %q -> %s: refused (%v), the table allows it", door, from, to, err)
				}
				if !legal {
					if err == nil {
						t.Errorf("%s %q -> %s: allowed, the table does not list it", door, from, to)
					} else if !IsCode(err, api.ErrCoreConflict) || ErrorReason(err) != "ILLEGAL_TRANSITION" {
						t.Errorf("%s %q -> %s: %v, want CORE-409 ILLEGAL_TRANSITION", door, from, to, err)
					}
				}
			}
		}
	}
}
