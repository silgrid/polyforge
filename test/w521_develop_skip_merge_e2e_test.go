// carries: packages/workspace/src/service/workspace-settings.ts, packages/settings/src/model/config-file.ts, packages/settings/src/store/config-file.ts
package test

import "testing"

func TestSkipConfigurationAcceptsMergeButNotReview(t *testing.T) {
	checkMergePolicy(t, "skip")
}
