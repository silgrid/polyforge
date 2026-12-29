// carries: internal/common/api/agent_mail.go, packages/contract/src/agent-index.ts

package test

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestStoppedLetterPrefix(t *testing.T) {
	const source = "packages/contract/src/agent-index.ts"
	if want := "stoppedLetterPrefix = '" + api.StoppedLetterPrefix + "';"; !strings.Contains(w68Raw(t, source), want) {
		t.Fatalf("%s does not say %s", source, want)
	}
}
