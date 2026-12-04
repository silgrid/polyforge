package main

// layout_test.go (polyforge#286 dev.29 A0): the Go field layout of every
// schema type — the order encoding/json writes a struct's fields in and each
// field's tag options — which the JSON Schemas cannot carry (their
// "properties" is an object, written with sorted keys). The TS contract
// generator (packages/pf-core/scripts/gen-contract.ts) orders the generated
// interfaces and the Go-style encoder's struct descriptors by it.
//
// conformance/tables/go-layout.json is pinned by TestGoLayoutIsCurrent;
// PF_WRITE_GO_LAYOUT=1 rewrites it. TestGoLayoutMatchesEncoder checks the
// order against encoding/json itself: every field set non-empty, the keys of
// the encoded object must come out in the layout's order. Like the rest of
// schemagen this links the Go engine packages, so it goes with them at the
// dev.29 cut; the table stays.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// layoutField is one encoded field, in encoding order.
type layoutField struct {
	Name      string `json:"name"`
	Go        string `json:"go"`
	Type      string `json:"type"`
	OmitEmpty bool   `json:"omitempty,omitempty"`
	OmitZero  bool   `json:"omitzero,omitempty"`
	String    bool   `json:"string,omitempty"`
	// Inline is the layout of an unnamed (or ungrouped) struct the field's
	// type reaches through pointers, slices, arrays and maps — the schema
	// inlines such a struct instead of referencing a file.
	Inline []layoutField `json:"inline,omitempty"`
}

type layoutType struct {
	Title  string        `json:"title"`
	Fields []layoutField `json:"fields"`
}

type layoutDoc struct {
	Comment string                `json:"comment"`
	Types   map[string]layoutType `json:"types"`
}

var layoutPath = filepath.Join(root, "conformance", "tables", "go-layout.json")

// layoutSet answers the layout of every schema file (path relative to the
// schema root → type layout), walking the same type closure generate does.
func layoutSet() map[string]layoutType {
	groupOf := map[string]string{}
	for g, pkg := range groups {
		groupOf[pkg] = g
	}
	for _, pkg := range cliSecondary {
		groupOf[pkg] = "cli"
	}
	set := newSchemaSet(groupOf, groups)
	out := map[string]layoutType{}
	var pending []reflect.Type
	for _, g := range sortedKeys(registry) {
		pending = append(pending, registry[g]...)
	}
	for len(pending) > 0 {
		t := pending[0]
		pending = pending[1:]
		f := set.fileOf(t)
		if f == "" {
			continue
		}
		if _, done := out[f]; done {
			continue
		}
		out[f] = layoutType{Title: t.PkgPath() + "." + t.Name()}
		fields := layoutFields(set, t, "", map[reflect.Type]bool{}, map[string]bool{}, &pending)
		out[f] = layoutType{Title: t.PkgPath() + "." + t.Name(), Fields: fields}
	}
	return out
}

// layoutFields answers t's encoded fields in encoding order, following the
// schema generator's rules (an embedded untagged struct flattened in place,
// the first spelling of a name wins, "-" dropped); named struct types of a
// grouped package met on the way are queued for their own entry.
func layoutFields(set *schemaSet, t reflect.Type, prefix string, seen map[reflect.Type]bool, names map[string]bool, pending *[]reflect.Type) []layoutField {
	if seen[t] {
		return nil
	}
	seen[t] = true
	var out []layoutField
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
				out = append(out, layoutFields(set, ft, prefix+f.Name+".", seen, names, pending)...)
				continue
			}
		}
		if !f.IsExported() {
			continue
		}
		if name == "" {
			name = f.Name
		}
		if names[name] {
			continue
		}
		names[name] = true
		lf := layoutField{Name: name, Go: prefix + f.Name, Type: f.Type.String(),
			OmitEmpty: hasOpt(opts, "omitempty"), OmitZero: hasOpt(opts, "omitzero"),
			String: hasOpt(opts, "string") && isScalar(f.Type)}
		if st := reachedStruct(f.Type); st != nil {
			if set.fileOf(st) != "" {
				*pending = append(*pending, st)
			} else {
				lf.Inline = layoutFields(set, st, "", map[reflect.Type]bool{}, map[string]bool{}, pending)
			}
		}
		out = append(out, lf)
	}
	return out
}

// reachedStruct answers the struct type t reaches through pointers, slices,
// arrays and maps (nil for a non-struct, time.Time, or a type that encodes
// itself).
func reachedStruct(t reflect.Type) reflect.Type {
	for {
		switch t.Kind() {
		case reflect.Pointer, reflect.Slice, reflect.Array, reflect.Map:
			t = t.Elem()
			continue
		case reflect.Struct:
			if t == timeType || t.Implements(marshalerType) || reflect.PointerTo(t).Implements(marshalerType) {
				return nil
			}
			return t
		}
		return nil
	}
}

func encodeLayout() ([]byte, error) {
	return encode(layoutDoc{
		Comment: "Go field layout of every conformance/schema type: encoding/json's field order and tag options (polyforge#286 dev.29 A0). Written by PF_WRITE_GO_LAYOUT=1 go test ./conformance/go/schemagen -run TestGoLayoutIsCurrent; read by packages/pf-core/scripts/gen-contract.ts.",
		Types:   layoutSet(),
	})
}

// TestGoLayoutIsCurrent: the committed conformance/tables/go-layout.json is
// exactly the layout of this tree's schema types, and names the same files
// and fields the schemas do (PF_WRITE_GO_LAYOUT=1 rewrites it).
func TestGoLayoutIsCurrent(t *testing.T) {
	want, err := encodeLayout()
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("PF_WRITE_GO_LAYOUT") == "1" {
		if err := os.MkdirAll(filepath.Dir(layoutPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(layoutPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(layoutPath)
	if err != nil {
		t.Fatalf("%v (PF_WRITE_GO_LAYOUT=1 go test ./conformance/go/schemagen -run TestGoLayoutIsCurrent writes it)", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("conformance/tables/go-layout.json is stale: run `PF_WRITE_GO_LAYOUT=1 go test ./conformance/go/schemagen -run TestGoLayoutIsCurrent` from the repository root, then `node packages/pf-core/scripts/gen-contract.ts`")
	}
	files, err := generate(root)
	if err != nil {
		t.Fatal(err)
	}
	layout := layoutSet()
	for rel, body := range files {
		if !strings.HasSuffix(rel, ".schema.json") {
			continue
		}
		var sch struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(body, &sch); err != nil {
			t.Fatal(err)
		}
		lt, ok := layout[rel]
		if !ok {
			t.Errorf("%s: no layout entry", rel)
			continue
		}
		if len(lt.Fields) != len(sch.Properties) {
			t.Errorf("%s: layout has %d fields, schema %d properties", rel, len(lt.Fields), len(sch.Properties))
		}
		for _, f := range lt.Fields {
			if _, ok := sch.Properties[f.Name]; !ok {
				t.Errorf("%s: layout field %q is no schema property", rel, f.Name)
			}
		}
	}
	if len(layout) != len(files)-2 {
		t.Errorf("layout has %d types, the schema tree %d", len(layout), len(files)-2)
	}
}

// TestGoLayoutMatchesEncoder: with every field of a schema type set to a
// non-empty value, encoding/json writes exactly the layout's names, in the
// layout's order — the layout is the encoder's order, not just the schema
// generator's reading of it.
func TestGoLayoutMatchesEncoder(t *testing.T) {
	groupOf := map[string]string{}
	for g, pkg := range groups {
		groupOf[pkg] = g
	}
	for _, pkg := range cliSecondary {
		groupOf[pkg] = "cli"
	}
	set := newSchemaSet(groupOf, groups)
	layout := layoutSet()
	types := map[string]reflect.Type{}
	var pending []reflect.Type
	for _, g := range sortedKeys(registry) {
		pending = append(pending, registry[g]...)
	}
	for len(pending) > 0 {
		ty := pending[0]
		pending = pending[1:]
		f := set.fileOf(ty)
		if f == "" || types[f] != nil {
			continue
		}
		types[f] = ty
		for i := 0; i < ty.NumField(); i++ {
			if st := reachedStruct(ty.Field(i).Type); st != nil {
				pending = append(pending, st)
			}
			if ty.Field(i).Anonymous {
				pending = append(pending, embeddedStructs(ty.Field(i).Type)...)
			}
		}
	}
	checked := 0
	for rel, ty := range types {
		lt, ok := layout[rel]
		if !ok {
			t.Errorf("%s: no layout entry", rel)
			continue
		}
		v := reflect.New(ty).Elem()
		for _, f := range lt.Fields {
			fv, err := fieldByPath(v, f.Go)
			if err != nil {
				t.Fatalf("%s.%s: %v", rel, f.Go, err)
			}
			fillNonEmpty(fv)
		}
		raw, err := json.Marshal(v.Interface())
		if err != nil {
			t.Fatalf("%s: encode: %v", rel, err)
		}
		keys, err := topKeys(raw)
		if err != nil {
			t.Fatalf("%s: %v", rel, err)
		}
		var want []string
		for _, f := range lt.Fields {
			want = append(want, f.Name)
		}
		if strings.Join(keys, ",") != strings.Join(want, ",") {
			t.Errorf("%s: encoding/json writes %v, the layout says %v", rel, keys, want)
		}
		checked++
	}
	if checked < 120 {
		t.Fatalf("only %d types checked", checked)
	}
}

// embeddedStructs answers the struct types an embedded field carries (they
// may reference grouped types of their own).
func embeddedStructs(t reflect.Type) []reflect.Type {
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct {
		return nil
	}
	var out []reflect.Type
	for i := 0; i < t.NumField(); i++ {
		if st := reachedStruct(t.Field(i).Type); st != nil {
			out = append(out, st)
		}
	}
	return out
}

// fieldByPath answers the settable field a layout Go path ("Embedded.Field")
// names, allocating nil embedded pointers on the way.
func fieldByPath(v reflect.Value, path string) (reflect.Value, error) {
	for _, part := range strings.Split(path, ".") {
		if v.Kind() == reflect.Pointer {
			if v.IsNil() {
				v.Set(reflect.New(v.Type().Elem()))
			}
			v = v.Elem()
		}
		v = v.FieldByName(part)
		if !v.IsValid() {
			return v, fmt.Errorf("no field %q", part)
		}
	}
	if !v.CanSet() {
		return v, fmt.Errorf("field not settable")
	}
	return v, nil
}

// fillNonEmpty sets v to a value neither omitempty nor omitzero drops.
func fillNonEmpty(v reflect.Value) {
	t := v.Type()
	switch {
	case t == timeType:
		v.Set(reflect.ValueOf(time.Unix(1, 0).UTC()))
		return
	case t == rawMessageType:
		v.Set(reflect.ValueOf(json.RawMessage(`1`)))
		return
	}
	switch t.Kind() {
	case reflect.String:
		v.SetString("x")
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(1)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(1)
	case reflect.Float32, reflect.Float64:
		v.SetFloat(1)
	case reflect.Pointer:
		v.Set(reflect.New(t.Elem()))
	case reflect.Slice:
		v.Set(reflect.MakeSlice(t, 1, 1))
	case reflect.Map:
		m := reflect.MakeMap(t)
		m.SetMapIndex(reflect.Zero(t.Key()), reflect.Zero(t.Elem()))
		v.Set(m)
	case reflect.Interface:
		v.Set(reflect.ValueOf(1))
	case reflect.Struct:
		// encoding/json never omits a struct under omitempty; a struct
		// under omitzero is set through its first settable field
		for i := 0; i < t.NumField(); i++ {
			if v.Field(i).CanSet() {
				fillNonEmpty(v.Field(i))
				return
			}
		}
	}
}

// topKeys answers the keys of a JSON object, in document order.
func topKeys(raw []byte) ([]string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, fmt.Errorf("not an object: %s", raw)
	}
	var keys []string
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		keys = append(keys, tok.(string))
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return nil, err
		}
	}
	return keys, nil
}
