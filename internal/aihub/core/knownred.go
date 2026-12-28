package core

// A maintainer's waiver of the known red a fix ticket carries (attrs
// known_red): it lets a release past the red until its end; the red stays
// known. The server lets a project maintainer or an admin through only; a step
// agent cannot reach it, as it holds no AIHub key.

import (
	"encoding/json"
	"reflect"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

const knownRedKey = "known_red"

// knownRedWaiverKey is written by WaiveKnownRed only: a waiver lets a release
// past the red, so every other write that plants or changes one is refused.
const knownRedWaiverKey = "waived"

// checkKnownRedWaiver refuses attrs whose known_red carries a waiver other than
// the stored one (stored is nil at create). A lane rewriting its record may
// carry the stored waiver as it read it, or leave it out: keepKnownRedWaiver
// puts it back.
func checkKnownRedWaiver(attrs, stored map[string]any) error {
	kr, ok := attrs[knownRedKey].(map[string]any)
	if !ok {
		return nil
	}
	w, has := kr[knownRedWaiverKey]
	if !has {
		return nil
	}
	if prev, ok := stored[knownRedKey].(map[string]any); ok && reflect.DeepEqual(prev[knownRedWaiverKey], w) {
		return nil
	}
	return Fail(api.ErrCoreBadInput, "KNOWN_RED_WAIVER_RESERVED",
		"attrs %s.%s is written by a maintainer's waiver only (POST /work-items/{id}/known-red/waive)", knownRedKey, knownRedWaiverKey)
}

// keepKnownRedWaiver: a lane's own rewrite of the known red never drops the
// stored waiver.
func keepKnownRedWaiver(stored map[string]any, value any) any {
	next, ok := value.(map[string]any)
	if !ok {
		return value
	}
	if prev, ok := stored[knownRedKey].(map[string]any); ok {
		if w, has := prev[knownRedWaiverKey]; has {
			next[knownRedWaiverKey] = w
		}
	}
	return next
}

// WaiveKnownRed waives an open known red, or replaces the waiver of a waived
// one. A settled red takes none.
func (m *WIManager) WaiveKnownRed(idOrSlug, actor string, req api.KnownRedWaive) (*WIView, error) {
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "a waiver states its reason")
	}
	until, err := time.Parse(time.RFC3339Nano, req.Until)
	if err != nil {
		return nil, Fail(api.ErrCoreBadInput, "", "until %q is not an RFC 3339 time with a zone", req.Until)
	}
	now := time.Now().UTC()
	if !until.After(now) {
		return nil, Fail(api.ErrCoreBadInput, "", "until %s is not later than now", req.Until)
	}
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	attrs, err := loadAttrsTx(tx, id)
	if err != nil {
		return nil, err
	}
	kr, ok := attrs[knownRedKey].(map[string]any)
	if !ok {
		return nil, Fail(api.ErrCoreConflict, "NO_KNOWN_RED", "work item %s carries no known red", idOrSlug)
	}
	if st, _ := kr["state"].(string); st != "open" && st != "waived" {
		return nil, Fail(api.ErrCoreConflict, "NO_KNOWN_RED", "work item %s's known red is %q: only an open or a waived one is waived", idOrSlug, st)
	}
	kr["state"] = "waived"
	at := now.Format(time.RFC3339Nano)
	kr["waived"] = map[string]any{"reason": reason, "until": until.UTC().Format(time.RFC3339), "by": actor, "at": at}
	blob, err := json.Marshal(attrs)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE work_items SET attrs=?1, updated_at=?2 WHERE id=?3`, string(blob), at, id); err != nil {
		return nil, err
	}
	if err := appendEventTx(tx, id, at, actor, "known_red_waived", map[string]any{"reason": reason, "until": until.UTC().Format(time.RFC3339)}); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}
