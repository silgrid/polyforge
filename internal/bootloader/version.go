package bootloader

import (
	"math/big"
	"regexp"
	"strings"
)

var (
	versionPattern = regexp.MustCompile(`^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
	strictVersion  = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`)
	digits         = regexp.MustCompile(`^\d+$`)
	leadingZero    = regexp.MustCompile(`^0\d+$`)
)

type versionInfo struct {
	core       [3]*big.Int
	prerelease []string // nil: none
}

// versionParts parses a SemVer reference version (§I1.3); nil when it is not one.
func versionParts(v string) *versionInfo {
	if len(v) > 128 {
		return nil
	}
	m := versionPattern.FindStringSubmatch(v)
	if m == nil {
		return nil
	}
	info := &versionInfo{}
	for i := 0; i < 3; i++ {
		info.core[i], _ = new(big.Int).SetString(m[i+1], 10)
	}
	if m[4] != "" {
		info.prerelease = strings.Split(m[4], ".")
		for _, p := range info.prerelease {
			if leadingZero.MatchString(p) {
				return nil
			}
		}
	}
	return info
}

// newer reports whether latest orders after current: the product release order
// when both are product versions, SemVer precedence otherwise.
func newer(latest, current string) bool {
	if a, b := parseReleaseVersion(latest), parseReleaseVersion(current); a != nil && b != nil {
		return compareReleaseKeys(a, b) > 0
	}
	a, b := versionParts(latest), versionParts(current)
	if a == nil || b == nil {
		return false
	}
	for i := 0; i < 3; i++ {
		if c := a.core[i].Cmp(b.core[i]); c != 0 {
			return c > 0
		}
	}
	if a.prerelease == nil || b.prerelease == nil {
		return a.prerelease == nil && b.prerelease != nil
	}
	for i := 0; i < len(a.prerelease) && i < len(b.prerelease); i++ {
		l, r := a.prerelease[i], b.prerelease[i]
		if l == r {
			continue
		}
		x, y := digits.MatchString(l), digits.MatchString(r)
		if x && y {
			li, _ := new(big.Int).SetString(l, 10)
			ri, _ := new(big.Int).SetString(r, 10)
			return li.Cmp(ri) > 0
		}
		if x == y {
			return l > r
		}
		return y
	}
	return len(a.prerelease) > len(b.prerelease)
}
