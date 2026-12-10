package bootloader

import (
	"bytes"
	"encoding/json"
	"math"
	"sort"
	"strings"
	"unicode/utf8"
)

// The JSON rules the state files, channel.json and the signed payloads are read
// with are JavaScript's: strict UTF-8, objects whose key set is exact, and
// "integers" that are safe JavaScript integers (1.0 is one, 2^53 is not).

type object map[string]json.RawMessage

// parseObject decodes b as one JSON object; invalid UTF-8, which encoding/json
// would replace silently, is refused.
func parseObject(b []byte) (object, bool) {
	if !utf8.Valid(b) {
		return nil, false
	}
	var o object
	if err := json.Unmarshal(b, &o); err != nil || o == nil {
		return nil, false
	}
	return o, true
}

func asObject(raw json.RawMessage) (object, bool) {
	if len(raw) == 0 || raw[0] != '{' {
		return nil, false
	}
	return parseObject(raw)
}

// keysAre reports whether o has exactly these keys.
func (o object) keysAre(keys ...string) bool {
	if o == nil || len(o) != len(keys) {
		return false
	}
	for _, k := range keys {
		if _, ok := o[k]; !ok {
			return false
		}
	}
	return true
}

func (o object) has(key string) bool { _, ok := o[key]; return ok }

// str is o[key] when it is a JSON string.
func (o object) str(key string) (string, bool) { return asString(o[key]) }

func asString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || raw[0] != '"' {
		return "", false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// safeInt is o[key] when it is a number that is a safe JavaScript integer.
func (o object) safeInt(key string) (int64, bool) { return asSafeInt(o[key]) }

func asSafeInt(raw json.RawMessage) (int64, bool) {
	if len(raw) == 0 || !(raw[0] == '-' || raw[0] >= '0' && raw[0] <= '9') {
		return 0, false
	}
	var f float64
	if json.Unmarshal(raw, &f) != nil || f != math.Trunc(f) || math.Abs(f) > 1<<53-1 {
		return 0, false
	}
	return int64(f), true
}

func isNull(raw json.RawMessage) bool { return string(bytes.TrimSpace(raw)) == "null" }

func asArray(raw json.RawMessage) ([]json.RawMessage, bool) {
	if len(raw) == 0 || raw[0] != '[' {
		return nil, false
	}
	var a []json.RawMessage
	if json.Unmarshal(raw, &a) != nil {
		return nil, false
	}
	return a, true
}

func sortedJoin(names []string) string {
	s := append([]string(nil), names...)
	sort.Strings(s)
	return strings.Join(s, ",")
}

// marshal is JSON.stringify's output for the values stage 0 writes: no HTML
// escaping, no trailing newline.
func marshal(v any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}

func rawOf(v any) json.RawMessage { return json.RawMessage(marshal(v)) }
