package core

// analysisfacts.go — what a ticket's analysis round found about it, kept in
// two reserved attrs keys: components (["<repo>:<component>", …],
// deduplicated, sorted, at most MaxAnalysisComponents) and foundational (a
// boolean). Scheduling trusts them, so their one writer is the machine
// holding the ticket's live analysis lease (WriteAnalysisFacts); a create,
// an attrs write (a step's included) and a session end refuse either key.
// Reachability: the server serves it as a signed machine route; a step
// agent cannot reach it — it holds no AIHub key and no machine key.

import (
	"encoding/json"
	"regexp"
	"sort"

	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	AnalysisComponentsKey   = "components"
	AnalysisFoundationalKey = "foundational"
	MaxAnalysisComponents   = 32
	// ReasonAnalysisFactsReserved refuses a write of either key through
	// any door but WriteAnalysisFacts (CORE-400).
	ReasonAnalysisFactsReserved = "ANALYSIS_FACTS_RESERVED"
	// ReasonAnalysisLeaseNotHeld refuses a facts write from a machine that
	// does not hold the ticket's live analysis lease (CORE-409).
	ReasonAnalysisLeaseNotHeld = "ANALYSIS_LEASE_NOT_HELD"
)

// analysisComponentPattern is one "<repo>:<component>": two printable
// parts, no space and no colon in either.
var analysisComponentPattern = regexp.MustCompile(`^[^\s:\p{C}]{1,128}:[^\s:\p{C}]{1,128}$`)

// AnalysisFactsWrite is the PUT /work-items/{id}/analysis-facts body: both
// facts, always together (an empty components list is a fact too). Nonce
// makes a repeated write's signed bytes distinct.
type AnalysisFactsWrite struct {
	Components   []string `json:"components"`
	Foundational *bool    `json:"foundational"`
	Nonce        string   `json:"nonce,omitempty"`
}

// checkAnalysisFacts refuses attrs carrying either reserved key, a null
// (a delete) included.
func checkAnalysisFacts(attrs map[string]any) error {
	for _, k := range []string{AnalysisComponentsKey, AnalysisFoundationalKey} {
		if _, has := attrs[k]; has {
			return Fail(api.ErrCoreBadInput, ReasonAnalysisFactsReserved,
				"attrs key %s is written by the ticket's analysis round only (PUT /work-items/{id}/analysis-facts)", k)
		}
	}
	return nil
}

// normalizeAnalysisComponents checks each entry and answers the list
// deduplicated and sorted.
func normalizeAnalysisComponents(in []string) ([]string, error) {
	if in == nil {
		return nil, Fail(api.ErrCoreBadInput, "", "components is a list of \"<repo>:<component>\" (empty when none)")
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, c := range in {
		if !analysisComponentPattern.MatchString(c) {
			return nil, Fail(api.ErrCoreBadInput, "", "component %q is not \"<repo>:<component>\" (no space or colon in either part)", c)
		}
		if !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	if len(out) > MaxAnalysisComponents {
		return nil, Fail(api.ErrCoreBadInput, "", "%d components: at most %d", len(out), MaxAnalysisComponents)
	}
	sort.Strings(out)
	return out, nil
}

// WriteAnalysisFacts replaces both facts of the work item, signed by
// machine, which must hold the ticket's live analysis lease; it records an
// analysis_facts_written event. updated_at stays: it is the content's
// compare-and-set, and the facts are no content edit.
func (m *WIManager) WriteAnalysisFacts(idOrSlug string, req AnalysisFactsWrite, actor, machine string) (*WIView, error) {
	components, err := normalizeAnalysisComponents(req.Components)
	if err != nil {
		return nil, err
	}
	if req.Foundational == nil {
		return nil, Fail(api.ErrCoreBadInput, "", "foundational is true or false")
	}
	if m.leases == nil {
		return nil, Fail(api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld, "this store serves no analysis lease")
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
	h, err := loadLeaseHolder(tx, LeaseKindAnalysis, id)
	if err != nil {
		return nil, err
	}
	if h == nil || h.expiresAtNS <= m.leases.now().UnixNano() || h.machineID == "" || h.machineID != machine {
		return nil, Fail(api.ErrCoreConflict, ReasonAnalysisLeaseNotHeld,
			"machine %s does not hold the analysis lease of %s: the analysis facts are its holder's to write", machine, id)
	}
	attrs, err := loadAttrsTx(tx, id)
	if err != nil {
		return nil, err
	}
	attrs[AnalysisComponentsKey] = components
	attrs[AnalysisFoundationalKey] = *req.Foundational
	blob, err := json.Marshal(attrs)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(blob), id); err != nil {
		return nil, err
	}
	payload := map[string]any{"components": components, "foundational": *req.Foundational, "machine_id": machine}
	if err := appendEventTx(tx, id, Now(), actor, "analysis_facts_written", payload); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// analysisFactsOf reads the two facts off attrs for a ready row: nil and
// false when never written, or when a value is not of its shape (an older
// AIHub took either key as a plain attr).
func analysisFactsOf(attrs map[string]any) ([]string, bool) {
	var components []string
	if list, ok := attrs[AnalysisComponentsKey].([]any); ok {
		components = make([]string, 0, len(list))
		for _, v := range list {
			s, ok := v.(string)
			if !ok {
				components = nil
				break
			}
			components = append(components, s)
		}
	}
	foundational, _ := attrs[AnalysisFoundationalKey].(bool)
	return components, foundational
}
