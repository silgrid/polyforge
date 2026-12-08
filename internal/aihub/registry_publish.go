package aihub

import "fmt"

// RegistryPublishEnv is the deployment switch for who publishes into the
// workflow registry, read once at start. Unset or empty: every human
// user's unscoped key, as before. "admin": the admins only — the public
// AIHub's setting, where the project releases its official lanes and
// everyone else reads the market. It is the process environment (the
// compose file's environment:), never a table: the AIHub's data shape
// stays the same, and an AIHub that predates it ignores it.
const RegistryPublishEnv = "PF_AIHUB_REGISTRY_PUBLISH"

// registryPublishPolicy reads the switch's value: admin-only or not; any
// other value is refused, so a typo never leaves the registry open.
func registryPublishPolicy(v string) (bool, error) {
	switch v {
	case "":
		return false, nil
	case "admin":
		return true, nil
	}
	return false, fmt.Errorf("%s=%q: want admin, or leave it unset (every human user's unscoped key publishes)", RegistryPublishEnv, v)
}
