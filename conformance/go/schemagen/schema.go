package main

// schema.go: Go type → JSON Schema (draft 2020-12 subset) by reflection,
// following encoding/json's rules: the json tag names a field ("-" drops
// it), an embedded struct without a tag is flattened, omitempty makes a
// field optional (every other field is always present, so required), a
// nil-able kind (pointer, slice, map, interface) also admits null, a
// `,string` option encodes the value as a string, []byte is base64 text,
// time.Time an RFC 3339 string, time.Duration an integer of nanoseconds,
// json.RawMessage and interfaces any value. A named struct type becomes
// its own file and is referenced; a type with its own MarshalJSON is
// described as any value (its shape is code, not fields).

import (
	"encoding"
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"time"
)

var (
	marshalerType     = reflect.TypeOf((*json.Marshaler)(nil)).Elem()
	textMarshalerType = reflect.TypeOf((*encoding.TextMarshaler)(nil)).Elem()
	timeType          = reflect.TypeOf(time.Time{})
	durationType      = reflect.TypeOf(time.Duration(0))
	rawMessageType    = reflect.TypeOf(json.RawMessage(nil))
)

// idBase is the base of every schema's $id (a reserved .invalid host:
// the ids name, they are never fetched); relative $refs resolve against
// it, so the files work from any directory they are copied to.
const idBase = "https://polyforge.invalid/conformance/schema/"

// schemaSet collects the schemas of one generation: one entry per named
// struct type, keyed by its file path relative to the schema root
// ("<group>/<Type>.schema.json"; a type of a group's secondary package
// "<group>/<package>.<Type>.schema.json").
type schemaSet struct {
	// groupOf maps a Go package path to its schema group (dir); primary
	// names each group's own package.
	groupOf map[string]string
	primary map[string]string
	files   map[string]map[string]any
	pending []reflect.Type
}

func newSchemaSet(groupOf, primary map[string]string) *schemaSet {
	return &schemaSet{groupOf: groupOf, primary: primary, files: map[string]map[string]any{}}
}

// fileOf answers the schema file of a named struct type ("" when its
// package belongs to no group: then it is inlined).
func (s *schemaSet) fileOf(t reflect.Type) string {
	g, ok := s.groupOf[t.PkgPath()]
	if !ok || t.Name() == "" {
		return ""
	}
	if s.primary[g] == t.PkgPath() {
		return g + "/" + t.Name() + ".schema.json"
	}
	return g + "/" + t.PkgPath()[strings.LastIndexByte(t.PkgPath(), '/')+1:] + "." + t.Name() + ".schema.json"
}

// add generates t's file (and, transitively, every named struct type it
// references in a grouped package).
func (s *schemaSet) add(t reflect.Type) {
	s.pending = append(s.pending, t)
	for len(s.pending) > 0 {
		t := s.pending[0]
		s.pending = s.pending[1:]
		f := s.fileOf(t)
		if f == "" || s.files[f] != nil {
			continue
		}
		s.files[f] = map[string]any{} // reserve against cycles
		body := s.structSchema(t, f)
		body["$schema"] = "https://json-schema.org/draft/2020-12/schema"
		body["$id"] = idBase + f
		body["title"] = t.PkgPath() + "." + t.Name()
		s.files[f] = body
	}
}

// ref answers a relative $ref from file from to file to.
func ref(from, to string) string {
	fd, td := dirOf(from), dirOf(to)
	if fd == td {
		return strings.TrimPrefix(to, td+"/")
	}
	return "../" + to
}

func dirOf(p string) string {
	if i := strings.LastIndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return ""
}

// nullable widens a schema to also admit null.
func nullable(sch map[string]any) map[string]any {
	if ty, ok := sch["type"].(string); ok {
		sch["type"] = []string{ty, "null"}
		return sch
	}
	return map[string]any{"anyOf": []any{sch, map[string]any{"type": "null"}}}
}

// typeSchema answers the schema of a value of type t written from file.
func (s *schemaSet) typeSchema(t reflect.Type, from string) map[string]any {
	switch {
	case t == timeType:
		return map[string]any{"type": "string", "format": "date-time"}
	case t == durationType:
		return map[string]any{"type": "integer", "description": "time.Duration: nanoseconds"}
	case t == rawMessageType:
		return map[string]any{"description": "json.RawMessage: any JSON value"}
	}
	if t.Kind() != reflect.Pointer && (t.Implements(marshalerType) || reflect.PointerTo(t).Implements(marshalerType)) {
		return map[string]any{"description": t.String() + " has its own MarshalJSON: any JSON value"}
	}
	if t.Kind() != reflect.Pointer && (t.Implements(textMarshalerType) || reflect.PointerTo(t).Implements(textMarshalerType)) {
		return map[string]any{"type": "string", "description": t.String() + " marshals as text"}
	}
	switch t.Kind() {
	case reflect.Bool:
		return map[string]any{"type": "boolean"}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return named(t, map[string]any{"type": "integer"})
	case reflect.Float32, reflect.Float64:
		return named(t, map[string]any{"type": "number"})
	case reflect.String:
		return named(t, map[string]any{"type": "string"})
	case reflect.Interface:
		return map[string]any{"description": "any JSON value"}
	case reflect.Pointer:
		return nullable(s.typeSchema(t.Elem(), from))
	case reflect.Slice:
		if t.Elem().Kind() == reflect.Uint8 {
			return nullable(map[string]any{"type": "string", "contentEncoding": "base64"})
		}
		return nullable(map[string]any{"type": "array", "items": s.typeSchema(t.Elem(), from)})
	case reflect.Array:
		return map[string]any{"type": "array", "items": s.typeSchema(t.Elem(), from),
			"minItems": t.Len(), "maxItems": t.Len()}
	case reflect.Map:
		return nullable(map[string]any{"type": "object", "additionalProperties": s.typeSchema(t.Elem(), from)})
	case reflect.Struct:
		if f := s.fileOf(t); f != "" {
			s.pending = append(s.pending, t)
			return map[string]any{"$ref": ref(from, f)}
		}
		return s.structSchema(t, from)
	}
	return map[string]any{"description": "unsupported Go kind " + t.Kind().String()}
}

// named notes a named scalar type's Go name.
func named(t reflect.Type, sch map[string]any) map[string]any {
	if t.Name() != "" && t.PkgPath() != "" {
		sch["description"] = "Go type " + t.PkgPath() + "." + t.Name()
	}
	return sch
}

// structSchema answers an object schema of struct type t's fields.
func (s *schemaSet) structSchema(t reflect.Type, from string) map[string]any {
	props := map[string]any{}
	var required []string
	s.fields(t, from, props, &required, map[reflect.Type]bool{})
	sort.Strings(required)
	out := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		out["required"] = required
	}
	return out
}

// fields adds t's encoded fields (embedded untagged structs flattened;
// the first spelling of a name wins, as the outer field shadows an inner
// one in encoding/json).
func (s *schemaSet) fields(t reflect.Type, from string, props map[string]any, required *[]string, seen map[reflect.Type]bool) {
	if seen[t] {
		return
	}
	seen[t] = true
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, opts, _ := strings.Cut(tag, ",")
		if f.Anonymous && name == "" {
			ft := f.Type
			if ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if ft.Kind() == reflect.Struct {
				s.fields(ft, from, props, required, seen)
				continue
			}
		}
		if !f.IsExported() {
			continue
		}
		if name == "" {
			name = f.Name
		}
		if _, dup := props[name]; dup {
			continue
		}
		var sch map[string]any
		if hasOpt(opts, "string") && isScalar(f.Type) {
			sch = map[string]any{"type": "string", "description": "a " + f.Type.Kind().String() + " encoded as a JSON string"}
		} else {
			sch = s.typeSchema(f.Type, from)
		}
		props[name] = sch
		if !hasOpt(opts, "omitempty") && !hasOpt(opts, "omitzero") {
			*required = append(*required, name)
		}
	}
}

func hasOpt(opts, want string) bool {
	for _, o := range strings.Split(opts, ",") {
		if o == want {
			return true
		}
	}
	return false
}

func isScalar(t reflect.Type) bool {
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Bool, reflect.String, reflect.Float32, reflect.Float64,
		reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return true
	}
	return false
}
