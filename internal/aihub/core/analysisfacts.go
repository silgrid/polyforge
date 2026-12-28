package core

// Scheduling trusts these two keys: their one writer is the machine holding the ticket's live analysis lease, every
// other door refuses them.

import (
	"regexp"
	"sort"

	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	AnalysisComponentsKey       = "components"
	AnalysisFoundationalKey     = "foundational"
	MaxAnalysisComponents       = 32
	ReasonAnalysisFactsReserved = "ANALYSIS_FACTS_RESERVED"
	ReasonAnalysisLeaseNotHeld  = "ANALYSIS_LEASE_NOT_HELD"
)

var analysisComponentPattern = regexp.MustCompile(`^[^\s:\p{C}]{1,128}:[^\s:\p{C}]{1,128}$`)

type AnalysisFactsWrite struct {
	Components   []string `json:"components"`
	Foundational *bool    `json:"foundational"`
	Nonce        string   `json:"nonce,omitempty"`
}

func checkAnalysisFacts(attrs map[string]any) error {
	for _, k := range []string{AnalysisComponentsKey, AnalysisFoundationalKey} {
		if _, has := attrs[k]; has {
			return Fail(api.ErrCoreBadInput, ReasonAnalysisFactsReserved,
				"attrs key %s is written by the ticket's analysis round only (PUT /work-items/{id}/analysis-facts)", k)
		}
	}
	return nil
}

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
	if err := updateAttrsTx(tx, id, func(attrs map[string]any) error {
		attrs[AnalysisComponentsKey] = components
		attrs[AnalysisFoundationalKey] = *req.Foundational
		return nil
	}); err != nil {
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
