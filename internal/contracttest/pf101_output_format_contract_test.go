// carries: skills/output-format/SKILL.md

package test

// pf101_output_format_contract_test.go (polyforge#101, AC5): the
// output-format skill's outdated mechanism claims are gone and the
// current ones are in — reverse pins (every absence paired with a
// positive marker in the same file, so none passes vacuously):
//
//   - "not for step agents (their outputs are schema-bound envelopes)":
//     step agents' narration is owner-facing free text; the step and
//     task prompts carry the short output-discipline rule themselves —
//     and the skill states the division: the persistent short rule sets
//     the floor, the skill carries the details;
//   - "It wakes the session (the harness turns it into a turn)": no
//     such mechanism exists; the attention grades stay, the wake claim
//     goes;
//   - "the skill loads again at the next session start": there is no
//     auto-reload; what persists across sessions and compaction is what
//     the harness context file carries (polyforge#286 dev.29: the doctor's
//     prompt-hygiene rows and `--fix-harness-prompts` are deferred, cut-list
//     Y3, so the skill no longer names that flag);
//   - the envelope face is the question card of a park on a question
//     (the retired v1 needs_input and the step ask are gone);
//   - the retired summarize lane is gone from the panel face; so is Pi
//     Web's 200-character panel cap (polyforge#286 dev.30: Pi Web left the
//     repository) — the host page's work-item views show a status on their
//     own, outside this skill.
//   - diagrams: the ```svg fence is drawn by the host page, not pi-web.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOutputFormatSkillDocumentsRendering(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(v1Root(t), filepath.Join("skills", "output-format", "SKILL.md")))
	if err != nil {
		t.Fatalf("skills/output-format/SKILL.md: %v", err)
	}
	s := string(b)
	flat := strings.Join(strings.Fields(s), " ")

	// every retired claim gone, each with its replacement present
	for _, gone := range []string{"schema-bound envelopes", "wakes the session", "loads again at the next session start", "needs_input", "`pf step ask`", "auto-answered", "The `summarize` lane", "Pi Web caps a panel summary", "pi-web renders the SVG"} {
		if strings.Contains(flat, gone) {
			t.Errorf("the skill still carries the retired claim %q", gone)
		}
	}
	for _, want := range []string{
		"the persistent short rule sets the floor, this skill carries the details", // the division
		"the short output-discipline rule",                                         // what the step/task prompts and context files carry
		"Surface it immediately",                                                   // the decision line's demand, without the wake claim
		"what the harness context file carries, not a reload of this skill",        // what persists across sessions and compaction
		"`--park question`",                                                        // the envelope face's subject
		"The host page's work-item views show a work item's status on their own",   // the panel face: page displays are not this skill's
		"the host page draws the fence as a picture",                               // where a ```svg fence renders
	} {
		if !strings.Contains(flat, want) {
			t.Errorf("the skill must carry %q", want)
		}
	}
	// the envelope face names the question card in its heading
	if !strings.Contains(s, "## Envelope face (a question card)") {
		t.Errorf("the envelope face's heading must name the question card")
	}
}
