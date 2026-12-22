// carries: docs/reference/config.md, docs/bundles.md, docs/reference/uds-routes.md, docs/reference/commands.md, docs/reference/workflow-contract.md, skills/polyforge/verbs/override.md, skills/polyforge/SKILL.md, docs/design/polyforge-vnext/01-workflow-skills.md, internal/contracttest/w78_params_texts_contract_test.go
package test

// The project snapshot and the per-ticket overlay have different lifetimes.

import (
	"strings"
	"testing"
)

// w78Has asserts every marker is in the flattened text of rel.
func w78Has(t *testing.T, rel, text string, markers ...string) {
	t.Helper()
	for _, m := range markers {
		if !strings.Contains(text, m) {
			t.Errorf("%s must carry the step-params marker %q", rel, m)
		}
	}
}

// w78Lacks asserts no retired marker is in the flattened text of rel.
func w78Lacks(t *testing.T, rel, text string, retired ...string) {
	t.Helper()
	for _, m := range retired {
		if strings.Contains(text, m) {
			t.Errorf("%s still carries %q — step attrs were removed and are no current mechanism", rel, m)
		}
	}
}

// w78Between answers the part of text from the first start marker up to
// the first end marker after it (to the end when none follows); "" when
// the start marker is absent.
func w78Between(text, start, end string) string {
	i := strings.Index(text, start)
	if i < 0 {
		return ""
	}
	rest := text[i:]
	if j := strings.Index(rest[len(start):], end); j >= 0 {
		return rest[:len(start)+j]
	}
	return rest
}

func TestParamsDocsContract(t *testing.T) {
	t.Run("config reference", func(t *testing.T) {
		const rel = "docs/reference/config.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			"### Project settings", "`[workspace.\"<path>\".project.<project>]`",
			"`workflows.<lane>.step.<id>.params` | String parameters keyed by names declared in the lane.",
			"A step entry's keys are `models`, `skip`, `by` and `params`",
			"Parameter precedence is lane default < project < work item.",
			"Only set a parameter the lane declares.",
			"`pf override <wi> --step <id> --param <name>=<value>` to change one",
			"`--clear-param <name>` to reveal the underlying value. Neither changes other tickets.",
			"The ticket workflow's project step settings are frozen on first claim.",
			"A re-claim or `pf answer` keeps the snapshot.",
			"one line of at most 256 bytes in UTF-8", "Empty strings are allowed, empty parameter tables are not.",
			"The session receives the effective `PF_PARAM_<NAME>`.",
		)
	})

	t.Run("workflow contract", func(t *testing.T) {
		const rel = "docs/reference/workflow-contract.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			"Parameter names to string defaults", "the step receives values as `PF_PARAM_*`",
			"`PF_PARAM_<NAME>` | Effective string parameter, with the name uppercased.",
		)
	})

	t.Run("bundle chapter", func(t *testing.T) {
		const rel = "docs/bundles.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			// the step key
			"- `params:` —",
			"use string defaults", "lane default < project < work item",
			"`PF_PARAM_<NAME>`",
		)
	})

	t.Run("uds routes", func(t *testing.T) {
		const rel = "docs/reference/uds-routes.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			// the write's action set
			"`param` `{name, value}` set one step param",
			"`clear_param` clear one",
			"a param the lane snapshot does not declare on the step",
			"invalid values and Pi models absent from `step-agent/models.json` are refused (`DAEMON-400`)",
			"skipping a non-session or already started step, or undoing a project skip is refused (`DAEMON-409`)",
			// the view
			"`params`: the step's param overrides",
		)
	})

	t.Run("command reference", func(t *testing.T) {
		const rel = "docs/reference/commands.md"
		text := w68Flat(t, rel)
		override := w78Between(text, "## `pf override`", " ## ")
		if override == "" {
			t.Fatalf("%s: the execution-plane summary's `override` entry is missing", rel)
		}
		w78Has(t, rel+" (the override summary)", override,
			"`--param <name>=<value>`",
			"`--clear-param <name>`: the lane must declare the name.",
			"Clearing reveals the frozen project value or lane default.",
		)
		// the workflows read face: each step param's final value and level
		w78Has(t, rel, text,
			"The header's `params` are lane defaults, not a table of `params.<project>.<name>` values.",
			"Use `pf override <wi>` for the values and sources on one ticket.",
		)
	})

	t.Run("override skill fragment", func(t *testing.T) {
		const rel = "skills/polyforge/verbs/override.md"
		text := w68Flat(t, rel)
		w78Has(t, rel, text,
			"pf override <id> --step <step-id> --param <name>=<value>",
			"pf override <id> --step <step-id> --clear-param <name>",
			"## Params",
			"The parameter name must be declared in `LANE.md`.",
			"Precedence is lane default < project < work item.",
			"A parameter override affects the named step only. Clear it to reveal the project or lane value.",
			"`PF_PARAM_<NAME>`", "Use one action per write.",
			"unsupported step type or undeclared parameter", "running step's skip or parameter change",
		)
	})

	t.Run("routing skill rule 5", func(t *testing.T) {
		const rel = "skills/polyforge/SKILL.md"
		text := w68Flat(t, rel)
		rule := w78Between(text, " 5. **", " 6. **")
		if rule == "" {
			t.Fatalf("%s: session rule 5 is missing", rel)
		}
		w78Has(t, rel+" (rule 5)", rule,
			"its models, step defaults, memory policy, task model list and butler filing rules live in AIHub project settings",
			"In Settings › AIHub › 项目, check the project's `models` and",
			"A claim freezes its settings.",
			"Use `pf override <wi>` to inspect the effective parameters and their sources for one run, not to change the workspace.",
			"See `verbs/override.md` and docs/reference/config.md.",
		)
	})

	t.Run("design doc", func(t *testing.T) {
		const rel = "docs/design/polyforge-vnext/01-workflow-skills.md"
		text := w68Flat(t, rel)
		w78Lacks(t, rel, text,
			"| `attrs` | map[string]{type, default}",
			"**Step attribute sections**",
			"attr_<name>.md",
			"Config.Attrs",
			"workspace.ComposeAttrs",
		)
		w78Has(t, rel, text,
			"| `params` |",
			"step `attrs` were removed",
		)
	})
}
