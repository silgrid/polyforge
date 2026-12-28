package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"github.com/silgrid/polyforge/internal/common/api"
)

func Sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func Fail(code, reason, format string, args ...any) *api.Error {
	detail := fmt.Sprintf(format, args...)
	e := &api.Error{Code: code, Detail: detail}
	if reason != "" {
		raw, _ := json.Marshal(map[string]string{"reason": reason})
		e.Extra = raw
	}
	return e
}

func FailExtra(code, reason string, fields map[string]string, format string, args ...any) *api.Error {
	e := &api.Error{Code: code, Detail: fmt.Sprintf(format, args...)}
	extra := map[string]string{}
	for k, v := range fields {
		extra[k] = v
	}
	if reason != "" {
		extra["reason"] = reason
	}
	if len(extra) > 0 {
		raw, _ := json.Marshal(extra)
		e.Extra = raw
	}
	return e
}
