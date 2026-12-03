// Package naming is the conformance oracle's copy of the work item path
// name (internal/common/api/types.go PathName at dev.28): the capsule
// directory and delivery branch name a black-box test computes from the
// AIHub record of a work item.
package naming

import (
	"regexp"
	"strings"
)

// PathName answers the path- and ref-safe readable name of a work item,
// "<project>-<seq>": the slug with its "#" replaced by "-"; the id when
// the slug is absent or not slug-shaped.
func PathName(slug, id string) string {
	if slugShape.MatchString(slug) {
		return strings.Replace(slug, "#", "-", 1)
	}
	return id
}

// slugShape is the slug a path or ref may be built from: an aihub project
// name and a decimal seq.
var slugShape = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}#[0-9]+$`)
