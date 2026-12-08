package aihub

import "testing"

func TestRegistryPublishPolicy(t *testing.T) {
	for _, c := range []struct {
		in    string
		admin bool
		ok    bool
	}{
		{"", false, true},
		{"admin", true, true},
		{"Admin", false, false},
		{" admin", false, false},
		{"all", false, false},
		{"anyone", false, false},
	} {
		admin, err := registryPublishPolicy(c.in)
		if (err == nil) != c.ok || admin != c.admin {
			t.Fatalf("%s=%q: admin %v err %v, want admin %v ok %v", RegistryPublishEnv, c.in, admin, err, c.admin, c.ok)
		}
	}
}
