package core

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// The station verifies the content against the hash when it freezes the lane.
func checkLanePinTx(_ queryRower, bundle any, pin *api.LanePin) error {
	name, _ := bundle.(string)
	if name == "" {
		return Fail(api.ErrCoreBadInput, "", "lane_pin needs a bundle_name: it pins the work item's lane")
	}
	if pin.Name != name {
		return Fail(api.ErrCoreBadInput, "", "lane_pin names %q, the work item's bundle_name is %q", pin.Name, name)
	}
	switch pin.Source {
	case "factory", "registry":
		if pin.Version < 1 {
			return Fail(api.ErrCoreBadInput, "", "a %s lane_pin needs a positive version", pin.Source)
		}
	case api.LaneSourceWorkspace:
		if pin.Version != 0 {
			return Fail(api.ErrCoreBadInput, "", "a workspace lane_pin has no version")
		}
	default:
		return Fail(api.ErrCoreBadInput, "", "lane_pin source %q: want factory, registry or workspace", pin.Source)
	}
	if !api.WorkflowHashRe.MatchString(pin.Hash) {
		return Fail(api.ErrCoreBadInput, "", "lane_pin needs a content hash (sha256:<hex>)")
	}
	return nil
}

// writeLanePinTx stores pin (nil clears it) on the work item.
func writeLanePinTx(tx *sql.Tx, wiID string, pin *api.LanePin, now string) error {
	var v any
	if pin != nil {
		raw, _ := json.Marshal(pin)
		v = string(raw)
	}
	_, err := tx.Exec(`UPDATE work_items SET lane_pin=?1, updated_at=?2 WHERE id=?3`, v, now, wiID)
	return err
}

// parseLanePin decodes a stored lane_pin column (nil for NULL).
func parseLanePin(raw sql.NullString) *api.LanePin {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var pin api.LanePin
	if json.Unmarshal([]byte(raw.String), &pin) != nil {
		return nil
	}
	return &pin
}

// backfillLanePinTx writes pin on a work item's FIRST claim when it has
// none (filed without one — not through a station); otherwise it writes
// nothing. The pin is checked as a create's.
func backfillLanePinTx(tx *sql.Tx, wiID string, pin *api.LanePin, now string) error {
	var bundle, current sql.NullString
	var claims int
	if err := tx.QueryRow(`SELECT bundle_name, lane_pin,
		(SELECT COUNT(*) FROM wi_events e WHERE e.work_item_id=w.id AND e.event_type='session_claimed')
		FROM work_items w WHERE id=?1`, wiID).Scan(&bundle, &current, &claims); err != nil {
		return err
	}
	if claims > 0 || current.Valid {
		return nil
	}
	if err := checkLanePinTx(tx, bundle.String, pin); err != nil {
		return err
	}
	return writeLanePinTx(tx, wiID, pin, now)
}
