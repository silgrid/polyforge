package workflow

// contract_adapt.go: the contract adapters. A lane that declares an earlier
// workflow contract (MinContractVersion <= N < ContractVersion) is
// rewritten, key tree to key tree, into the current contract before the
// loader judges it, so the executor only ever sees the current model. Each
// adapter rewrites one version into the next; a chain runs them in order.
// TS twin: packages/pf-core/src/workflow/contract-adapt.ts (same rewrites,
// same notes). conformance/tables/contract-adapt-vectors.json pins both,
// and the registry pin is red while a version of the window has no adapter
// or no vector.
//
// An adapter rewrites only what parses as the shape it expects and leaves
// anything else to the loader's own checks, so a malformed lane reports the
// same defects it would have reported as a current one.

import (
	"fmt"

	"gopkg.in/yaml.v3"
)

// ContractAdapter rewrites the lane key tree of contract From into
// contract To (= From + 1); Notes say what it maps, fixed per adapter.
type ContractAdapter struct {
	From, To int
	Rewrite  func(root *yaml.Node)
	Notes    []string
}

// Adapted is how a lane of an earlier contract was read: the contract it
// declares and the notes of every adapter it went through.
type Adapted struct {
	From  int
	Notes []string
}

// dropKey removes every pair of mapping m whose key is the scalar key.
func dropKey(m *yaml.Node, key string) {
	if m == nil || m.Kind != yaml.MappingNode {
		return
	}
	kept := make([]*yaml.Node, 0, len(m.Content))
	for i := 0; i+1 < len(m.Content); i += 2 {
		if k := m.Content[i]; k.Kind == yaml.ScalarNode && k.Value == key {
			continue
		}
		kept = append(kept, m.Content[i], m.Content[i+1])
	}
	if len(m.Content)%2 == 1 {
		kept = append(kept, m.Content[len(m.Content)-1])
	}
	m.Content = kept
}

// mappingValue answers the value of the first pair of mapping m keyed key.
func mappingValue(m *yaml.Node, key string) *yaml.Node {
	if m == nil || m.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if k := m.Content[i]; k.Kind == yaml.ScalarNode && k.Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

// Contract 2 removed the run-time question: a step no longer asks the
// owner. A gate is protected without a key, and a step that needs a person
// hands off blocked with its park; the lane text cannot be rewritten, so a
// step definition that still calls the removed verb fails at that call.
var v1to2 = ContractAdapter{
	From: 1, To: 2,
	Rewrite: func(root *yaml.Node) {
		dropKey(root, "owner_asks")
		steps := mappingValue(root, "steps")
		if steps == nil || steps.Kind != yaml.SequenceNode {
			return
		}
		for _, s := range steps.Content {
			dropKey(s, "protected_stop")
		}
	},
	Notes: []string{
		"owner_asks dropped: a step no longer asks the owner at run time; a step that needs a person hands off blocked and the work item parks until someone answers",
		"protected_stop dropped: it guarded a stop the run-time question made; nothing replaces it (a gate is protected on its own)",
		"a step definition that still runs pf step ask fails at that call (unknown subcommand): hand off blocked with a park instead",
	},
}

// ContractAdapters is every adapter of the window, oldest first.
var ContractAdapters = []ContractAdapter{v1to2}

// declaredContract answers the contract a workflow.yaml root mapping
// declares, read the way the loader reads it (the first `contract` pair,
// an integer scalar within the range both loaders read exactly).
func declaredContract(root *yaml.Node) (int, bool) {
	n := mappingValue(root, "contract")
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!int" {
		return 0, false
	}
	var v int64
	if n.Decode(&v) != nil || v < -(1<<53-1) || v > 1<<53-1 {
		return 0, false
	}
	return int(v), true
}

// adaptLane rewrites root from contract from into ContractVersion, adapter
// by adapter, and answers how (nil when from is outside
// [MinContractVersion, ContractVersion)). A missing link is a build defect
// the registry pin catches.
func adaptLane(root *yaml.Node, from int) *Adapted {
	if from < MinContractVersion || from >= ContractVersion {
		return nil
	}
	a := &Adapted{From: from}
	for v := from; v < ContractVersion; v++ {
		var ad *ContractAdapter
		for i := range ContractAdapters {
			if ContractAdapters[i].From == v {
				ad = &ContractAdapters[i]
			}
		}
		if ad == nil {
			panic(fmt.Sprintf("workflow: no contract adapter from %d to %d", v, v+1))
		}
		ad.Rewrite(root)
		a.Notes = append(a.Notes, ad.Notes...)
	}
	return a
}
