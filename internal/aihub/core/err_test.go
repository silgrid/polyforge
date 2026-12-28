package core

import (
	"encoding/json"

	"github.com/silgrid/polyforge/internal/common/api"
)

func IsCode(err error, code string) bool {
	ae, ok := err.(*api.Error)
	return ok && ae.Code == code
}

func ErrorReason(err error) string {
	ae, ok := err.(*api.Error)
	if !ok || len(ae.Extra) == 0 {
		return ""
	}
	var m map[string]string
	if json.Unmarshal(ae.Extra, &m) != nil {
		return ""
	}
	return m["reason"]
}
