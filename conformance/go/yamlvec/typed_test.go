package yamlvec

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"time"

	"gopkg.in/yaml.v3"
)

// The typed-decode vectors ("typed" in the vector file): yaml.Unmarshal
// (or a Decoder with KnownFields) into Go types beyond the records' fixed
// targets — every scalar kind and width, pointers, slices, typed maps,
// interface{} maps, yaml.Node fields, nested and inline structs, inline
// maps, Duration — so the TS decoder's type descriptors are pinned by Go.
// packages/pf-core/test/yaml-vectors.test.ts declares the same types as
// descriptors (field for field, in this order).

type tInner struct {
	A int    `yaml:"a"`
	B string `yaml:"b"`
}

type TBase struct {
	E1 string `yaml:"e1"`
	E2 *int   `yaml:"e2"`
}

type tAll struct {
	I     int                         `yaml:"i"`
	I8    int8                        `yaml:"i8"`
	I32   int32                       `yaml:"i32"`
	U     uint                        `yaml:"u"`
	U8    uint8                       `yaml:"u8"`
	U64   uint64                      `yaml:"u64"`
	F32   float32                     `yaml:"f32"`
	F64   float64                     `yaml:"f64"`
	B     bool                        `yaml:"b"`
	S     string                      `yaml:"s"`
	D     time.Duration               `yaml:"d"`
	P     *string                     `yaml:"p"`
	PS    *tInner                     `yaml:"ps"`
	Sl    []string                    `yaml:"sl"`
	SlI   []int                       `yaml:"sli"`
	M     map[string]int              `yaml:"m"`
	MA    map[string]interface{}      `yaml:"ma"`
	MI    map[interface{}]interface{} `yaml:"mi"`
	Any   interface{}                 `yaml:"any"`
	N     yaml.Node                   `yaml:"n"`
	In    tInner                      `yaml:"in"`
	InS   []tInner                    `yaml:"ins"`
	TBase `yaml:",inline"`
}

type tRest struct {
	Name string                 `yaml:"name"`
	Rest map[string]interface{} `yaml:",inline"`
}

type TInner2 struct {
	A int `yaml:"a"`
}

type tInlinePtr struct {
	*TInner2 `yaml:",inline"`
	X        int `yaml:"x"`
}

type typedVec struct {
	Type  string `json:"type"`
	In    string `json:"in"`
	Known bool   `json:"known,omitempty"`
	Res   any    `json:"res"`
}

// rtyped is typed() driven by the static Go type: a struct is the list of
// its field values in declaration order.
func rtyped(v reflect.Value) any {
	switch v.Type() {
	case reflect.TypeOf(yaml.Node{}):
		n := v.Interface().(yaml.Node)
		return map[string]any{"node": encodeNode(&n)}
	case reflect.TypeOf(time.Duration(0)):
		return map[string]any{"i": strconv.FormatInt(v.Int(), 10)}
	}
	switch v.Kind() {
	case reflect.Interface:
		if v.IsNil() {
			return nil
		}
		return typed(v.Interface())
	case reflect.Ptr:
		if v.IsNil() {
			return nil
		}
		return rtyped(v.Elem())
	case reflect.Struct:
		fields := []any{}
		for i := 0; i < v.NumField(); i++ {
			fields = append(fields, rtyped(v.Field(i)))
		}
		return map[string]any{"struct": fields}
	case reflect.Slice:
		if v.IsNil() {
			return nil
		}
		out := []any{}
		for i := 0; i < v.Len(); i++ {
			out = append(out, rtyped(v.Index(i)))
		}
		return map[string]any{"a": out}
	case reflect.Map:
		if v.IsNil() {
			return nil
		}
		if v.Type().Key().Kind() == reflect.String {
			keys := v.MapKeys()
			sort.Slice(keys, func(i, j int) bool { return keys[i].String() < keys[j].String() })
			out := []any{}
			for _, k := range keys {
				out = append(out, []any{k.String(), rtyped(v.MapIndex(k))})
			}
			return map[string]any{"m": out}
		}
		type kv struct {
			key, val []byte
			k, v     any
		}
		var kvs []kv
		for _, k := range v.MapKeys() {
			tk, te := typed(k.Interface()), rtyped(v.MapIndex(k))
			b, _ := json.Marshal(tk)
			bv, _ := json.Marshal(te)
			kvs = append(kvs, kv{b, bv, tk, te})
		}
		sort.Slice(kvs, func(i, j int) bool {
			if c := bytes.Compare(kvs[i].key, kvs[j].key); c != 0 {
				return c < 0
			}
			return bytes.Compare(kvs[i].val, kvs[j].val) < 0
		})
		out := []any{}
		for _, e := range kvs {
			out = append(out, []any{e.k, e.v})
		}
		return map[string]any{"M": out}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return map[string]any{"i": strconv.FormatInt(v.Int(), 10)}
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return map[string]any{"u": strconv.FormatUint(v.Uint(), 10)}
	case reflect.Float32, reflect.Float64:
		if math.IsNaN(v.Float()) {
			return map[string]any{"f": "NaN"}
		}
		return map[string]any{"f": fmt.Sprintf("%016x", math.Float64bits(v.Float()))}
	case reflect.Bool:
		return map[string]any{"b": v.Bool()}
	case reflect.String:
		return map[string]any{"s": v.String()}
	}
	return map[string]any{"other": fmt.Sprintf("%T %v", v.Interface(), v.Interface())}
}

func typedCase[T any](name, in string, known bool) typedVec {
	tv := typedVec{Type: name, In: in, Known: known}
	func() {
		defer func() {
			if p := recover(); p != nil {
				tv.Res = panicValue(p)
			}
		}()
		var v T
		var err error
		if known {
			dec := yaml.NewDecoder(bytes.NewReader([]byte(in)))
			dec.KnownFields(true)
			err = dec.Decode(&v)
		} else {
			err = yaml.Unmarshal([]byte(in), &v)
		}
		if err != nil {
			tv.Res = errValue(err)
			return
		}
		tv.Res = map[string]any{"v": rtyped(reflect.ValueOf(&v).Elem())}
	}()
	return tv
}

func typedVectors() []typedVec {
	full := "i: 1\ni8: -8\ni32: 32\nu: 5\nu8: 255\nu64: 18446744073709551615\nf32: 1.1\nf64: 2.5\nb: yes\ns: str\nd: 1h30m\n" +
		"p: hello\nps: {a: 1, b: x}\nsl: [a, b]\nsli: [1, ~, 3]\nm: {x: 1, y: 2}\nma: {k: [1, 2.5]}\nmi: {1: a, true: b, ~: c}\n" +
		"any: {a: 1}\nn: {deep: [1]} # c\nin: {a: 2}\nins: [{a: 1}, {b: y}]\ne1: base\ne2: 7\n"
	all := []string{
		full,
		"i8: 300\nu8: -1\nu: -5\nu64: 1.5\ni: 1e3\nf32: 1e40\nd: 5\nb: maybe\n",
		"i8: 127\ni32: -2147483649\nu8: 256\nu: 18446744073709551616\nf64: 0x10\n",
		"i: 1.0\nu: 1e19\nu64: -1.0\nf32: 16777217\ns: !!binary aGVsbG8=\nb: Off\nd: -2m3.5s\n",
		"i: 9.223372036854775808e18\nu64: 1.8446744073709551615e19\n",
		"i: -.inf\nu: .nan\nu8: .inf\n",
		"i: 1\ni: 2\n",
		"&k i: 1\n*k : 2\n",
		"i: ~\np: ~\nsl: ~\nm: ~\nany: ~\nps: ~\nin: ~\nn: ~\nmi: ~\n",
		"sl: x\nm: [1]\nin: 5\ni: [1]\ns: {a: 1}\nb: 1\nd: 1h-\nsli: {a: 1}\n",
		"base: &b {i: 1, s: x, e1: q}\n<<: *b\ns: y\n",
		"<<: [{i: 1}, {i: 2, s: z}]\ni: 3\n",
		"<<: {i: 1}\n[x]: y\n",
		"<<: 5\n",
		"!!null {e1: x}\n",
		"!!null {i: 1}\n",
		"- 1\n",
		"plain\n",
		"",
		"m: {a: 1, b: x, c: ~, d: 0x10}\nsli: [1, x, 3, 2.0, ~]\n",
		"ma: {a: {b: [c, {d: e}]}}\nmi: {1: {2: 3}, [x]: 1}\n",
		"ps: {a: 1}\nps: {b: 2}\n",
		"in: {a: 1, a: 2}\n",
		"ins: [{a: x}, {zz: 1}]\n",
		"n: &a [1, *a]\nany: *a\n",
		"s: 2001-12-14\nany: 2001-12-14T21:59:43.10-05:00\nma: {t: 2001-12-14}\n",
		"e2: ~\ne1: [x]\n",
		"? [i]\n: 1\n",
		"d: 1.5\n",
		"s: !!int 12\ni: !!int x\n",
	}
	var out []typedVec
	for _, in := range all {
		out = append(out, typedCase[tAll]("tAll", in, false))
	}
	out = append(out,
		typedCase[tAll]("tAll", "i: 1\nzzz: 2\nps: {q: 1}\n", true),
		typedCase[tAll]("tAll", full, true),
		typedCase[tRest]("tRest", "name: x\nother: 1\nmore: [a]\n", false),
		typedCase[tRest]("tRest", "name: x\nname: y\n", false),
		typedCase[tRest]("tRest", "other: 1\n", true),
		typedCase[tRest]("tRest", "<<: {a: 1, name: n}\nb: 2\n", false),
		typedCase[tInlinePtr]("tInlinePtr", "a: 1\nx: 2\n", false),
		typedCase[tInlinePtr]("tInlinePtr", "x: 2\n", false),
		typedCase[tInlinePtr]("tInlinePtr", "!!null {a: 1}\n", false),
		typedCase[[]int]("[]int", "[1, ~, x, 3]\n", false),
		typedCase[[]int]("[]int", "~\n", false),
		typedCase[[]int]("[]int", "[]\n", false),
		typedCase[map[string]int]("map[string]int", "{a: 1, b: x, c: ~}\n", false),
		typedCase[map[string]int]("map[string]int", "{1: 2}\n", false),
		typedCase[map[interface{}]interface{}]("map[interface {}]interface {}", "{1: a, 1.5: b, x: c}\n", false),
		typedCase[map[interface{}]interface{}]("map[interface {}]interface {}", "{1: a, [x]: b}\n", false),
		typedCase[string]("string", "123\n", false),
		typedCase[string]("string", "[a]\n", false),
		typedCase[int8]("int8", "200\n", false),
		typedCase[uint8]("uint8", "255\n", false),
		typedCase[float32]("float32", "3.4e39\n", false),
		typedCase[*int]("*int", "~\n", false),
		typedCase[*int]("*int", "5\n", false),
		typedCase[time.Duration]("time.Duration", "1h\n", false),
		typedCase[time.Duration]("time.Duration", "abc\n", false),
		typedCase[yaml.Node]("yaml.Node", "a: [1]\n", false),
		typedCase[interface{}]("interface {}", "[1, {a: b}, 2001-12-14, .nan, 18446744073709551615]\n", false),
	)
	return out
}
