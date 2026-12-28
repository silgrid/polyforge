package tsbridge

import (
	"tailscale.com/ipn"
)

// hostStore is the ipn.StateStore backed by Kotlin (Keystore AES-GCM files in noBackupFilesDir).
type hostStore struct{}

func (hostStore) ReadState(id ipn.StateKey) ([]byte, error) {
	h := currentHost()
	if h == nil {
		return nil, ipn.ErrStateNotExist
	}
	b, err := h.ReadState(string(id))
	if err != nil {
		return nil, err
	}
	if len(b) == 0 {
		return nil, ipn.ErrStateNotExist
	}
	return b, nil
}

func (hostStore) WriteState(id ipn.StateKey, bs []byte) error {
	h := currentHost()
	if h == nil {
		return errNoServer
	}
	return h.WriteState(string(id), bs)
}
