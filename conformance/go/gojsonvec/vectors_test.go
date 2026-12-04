package gojsonvec

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
	"unicode/utf8"
)

// vecPath is the pinned vector file (the test runs in conformance/go/gojsonvec).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "gojson-vectors.json")

const regen = "PF_WRITE_GOJSON_VECTORS=1 go test ./conformance/go/gojsonvec (from the repository root)"

// The struct vectors' type; packages/pf-core/test/gojson.test.ts declares
// the same layout as a TS descriptor (vecAll there).
type vecInner struct {
	A string `json:"a"`
	B int    `json:"b,omitempty"`
}

type VecBase struct {
	E1 string `json:"e1"`
	E2 int    `json:"e2,omitempty"`
}

type vecAll struct {
	S    string          `json:"s"`
	SO   string          `json:"so,omitempty"`
	I    int             `json:"i"`
	IO   int             `json:"io,omitempty"`
	I64  int64           `json:"i64"`
	U64  uint64          `json:"u64"`
	F    float64         `json:"f"`
	FO   float64         `json:"fo,omitempty"`
	F32  float32         `json:"f32"`
	B    bool            `json:"b"`
	BO   bool            `json:"bo,omitempty"`
	P    *string         `json:"p"`
	PO   *string         `json:"po,omitempty"`
	PI   *int            `json:"pi,omitempty"`
	Sl   []string        `json:"sl"`
	SlO  []string        `json:"slo,omitempty"`
	SlZ  []string        `json:"slz,omitzero"`
	M    map[string]int  `json:"m"`
	MO   map[string]int  `json:"mo,omitempty"`
	MA   map[string]any  `json:"ma,omitempty"`
	Any  any             `json:"any"`
	AnyO any             `json:"anyo,omitempty"`
	Raw  json.RawMessage `json:"raw"`
	RawO json.RawMessage `json:"rawo,omitempty"`
	T    time.Time       `json:"t"`
	TO   time.Time       `json:"to,omitempty"`
	TZ   time.Time       `json:"tz,omitzero"`
	D    time.Duration   `json:"d"`
	By   []byte          `json:"by"`
	Str  int             `json:"str,string"`
	In   vecInner        `json:"in"`
	InP  *vecInner       `json:"inp,omitempty"`
	InS  []vecInner      `json:"ins"`
	InZ  vecInner        `json:"inz,omitzero"`
	VecBase
	Untagged string
	Skip     string `json:"-"`
	Dash     string `json:"-,"`
}

type strVec struct {
	Name      string `json:"name"`
	BytesB64  string `json:"bytes_b64"`
	ValidUTF8 bool   `json:"valid_utf8"`
	HTML      string `json:"html"`
	NoHTML    string `json:"nohtml"`
}

type numVec struct {
	Type string `json:"type"`
	In   string `json:"in"`
	Out  string `json:"out"`
}

type inOut struct {
	In  string `json:"in"`
	Out string `json:"out"`
}

type textVec struct {
	In     string `json:"in"`
	HTML   string `json:"html"`
	NoHTML string `json:"nohtml"`
}

type structVec struct {
	Name string `json:"name"`
	In   string `json:"in"`
	// Marshal = json.Marshal; Indent = json.MarshalIndent(v, "", "  ");
	// IndentPrefix = json.MarshalIndent(v, ">", "\t"); EncoderNoHTML = an
	// Encoder with SetEscapeHTML(false) and SetIndent("", "  ") (its
	// trailing newline included).
	Marshal       string `json:"marshal"`
	Indent        string `json:"indent"`
	IndentPrefix  string `json:"indent_prefix"`
	EncoderNoHTML string `json:"encoder_nohtml"`
}

// caseVec is one input of a named Go type (the TS test declares the same
// type): Out is json.Marshal of what json.Unmarshal made of In, or, with
// Error, the error Go answered.
type caseVec struct {
	Type  string `json:"type"`
	In    string `json:"in"`
	Out   string `json:"out"`
	Error bool   `json:"error,omitempty"`
}

// bitsVec is a float by its IEEE bits (hex) and its encoding.
type bitsVec struct {
	Type string `json:"type"`
	Bits string `json:"bits"`
	Out  string `json:"out"`
}

// The review cases' types (polyforge#286 A0 review): `,string` per kind,
// decode strictness, duplicate keys, folding, omitzero on nested times.
type vecStrOpt struct {
	I  int           `json:"i,string"`
	P  *int          `json:"p,string"`
	PP **int         `json:"pp,string"`
	B  bool          `json:"b,string"`
	F  float64       `json:"f,string"`
	S  string        `json:"s,string"`
	D  time.Duration `json:"d,string"`
	U  uint8         `json:"u,string"`
}

type decInt struct {
	N int64 `json:"n"`
}

type decUint struct {
	N uint64 `json:"n"`
}

type decF64 struct {
	F float64 `json:"f"`
}

type decF32 struct {
	F float32 `json:"f"`
}

type decXY struct {
	X int `json:"x"`
	Y int `json:"y"`
}

type decMerge struct {
	A  decXY            `json:"a"`
	P  *decXY           `json:"p"`
	M  map[string]int   `json:"m"`
	L  []int            `json:"l"`
	S  []decXY          `json:"s"`
	MS map[string]decXY `json:"ms"`
}

type decStr struct {
	N int    `json:"n,string"`
	S string `json:"s,string"`
}

type decTime struct {
	T time.Time `json:"t"`
}

type decFold struct {
	S int `json:"s"`
	K int `json:"k"`
	I int `json:"i"`
}

type decBytes struct {
	B []byte `json:"b"`
}

type decZT struct {
	W struct {
		T time.Time `json:"t"`
	} `json:"w,omitzero"`
	TT time.Time    `json:"tt,omitzero"`
	A  [1]time.Time `json:"a,omitzero"`
}

type vectors struct {
	Comment string      `json:"comment"`
	Go      string      `json:"go"`
	Strings []strVec    `json:"strings"`
	Numbers []numVec    `json:"numbers"`
	Times   []inOut     `json:"times"`
	Maps    []textVec   `json:"maps"`
	Compact []textVec   `json:"compact"`
	Structs []structVec `json:"structs"`
	Cases   []caseVec   `json:"cases"`
	Floats  []bitsVec   `json:"floats"`
}

// decodeCase runs In through json.Unmarshal into a new T, then json.Marshal.
func decodeCase[T any](typ, in string) caseVec {
	var x T
	if err := json.Unmarshal([]byte(in), &x); err != nil {
		return caseVec{Type: typ, In: in, Out: err.Error(), Error: true}
	}
	b, err := json.Marshal(x)
	if err != nil {
		return caseVec{Type: typ, In: in, Out: err.Error(), Error: true}
	}
	return caseVec{Type: typ, In: in, Out: string(b)}
}

func indentCase(in string) caseVec {
	var buf bytes.Buffer
	if err := json.Indent(&buf, []byte(in), "", "\t"); err != nil {
		return caseVec{Type: "indent", In: in, Out: err.Error(), Error: true}
	}
	return caseVec{Type: "indent", In: in, Out: buf.String()}
}

// xorshift is a fixed pseudo-random sequence (the vectors must not change
// between runs).
type xorshift uint64

func (x *xorshift) next() uint64 {
	*x ^= *x << 13
	*x ^= *x >> 7
	*x ^= *x << 17
	return uint64(*x)
}

func floatVectors() []bitsVec {
	var out []bitsVec
	f32 := func(f float32) {
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], math.Float32bits(f))
		out = append(out, bitsVec{"float32", fmt.Sprintf("%x", b), string(must(json.Marshal(f)))})
	}
	f64 := func(f float64) {
		out = append(out, bitsVec{"float64", fmt.Sprintf("%016x", math.Float64bits(f)), string(must(json.Marshal(f)))})
	}
	for e := -149; e <= 127; e++ {
		f32(float32(math.Ldexp(1, e)))
	}
	for e := -1074; e <= 1023; e += 7 {
		f64(math.Ldexp(1, e))
	}
	rng := xorshift(0x9e3779b97f4a7c15)
	for n := 0; n < 1500; {
		bits := uint32(rng.next())
		if bits>>23&0xff == 0xff {
			continue // Inf/NaN: encoding/json refuses them
		}
		f32(math.Float32frombits(bits))
		n++
	}
	for n := 0; n < 1500; {
		bits := rng.next()
		if bits>>52&0x7ff == 0x7ff {
			continue
		}
		f64(math.Float64frombits(bits))
		n++
	}
	return out
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func marshalNoHTML(v any, prefix, indent string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent(prefix, indent)
	if err := enc.Encode(v); err != nil {
		panic(err)
	}
	return buf.String()
}

func trimNL(s string) string { return s[:len(s)-1] }

func build() vectors {
	v := vectors{
		Comment: "encoding/json outputs for the TS Go-style encoder's edge cases (polyforge#286 dev.29 A0). Written by " + regen + "; replayed by packages/pf-core/test/gojson.test.ts.",
		Go:      "encoding/json v1 (GOEXPERIMENT without jsonv2)",
	}
	strs := []struct{ name, s string }{
		{"plain", "hello"},
		{"html", `<a href="x">&amp;</a>`},
		{"quote-backslash-slash", `"\/`},
		{"short-escapes", "\b\f\n\r\t"},
		{"control", "\x00\x01\x1f\x7f"},
		{"line-separators", "a\u2028b\u2029c"},
		{"non-ascii", "é中文😀"},
		{"replacement-char", "\ufffd"},
		{"invalid-byte", "a\xffb"},
		{"truncated-sequence", "a\xc3"},
		{"surrogate-bytes", "\xed\xa0\x80"},
		{"overlong", "\xc0\xaf"},
		{"empty", ""},
	}
	for _, s := range strs {
		v.Strings = append(v.Strings, strVec{Name: s.name, BytesB64: base64.StdEncoding.EncodeToString([]byte(s.s)),
			ValidUTF8: utf8.ValidString(s.s), HTML: string(must(json.Marshal(s.s))), NoHTML: trimNL(marshalNoHTML(s.s, "", ""))})
	}
	for _, in := range []string{"0", "-0", "1", "-1", "1.5", "0.1", "0.2", "0.30000000000000004", "100", "1e20", "1e21",
		"1.5e21", "123456789012345680000", "1e-6", "1e-7", "9.999999e-7", "1.0000001e-7", "5e-324", "1.7976931348623157e308",
		"2.5e-8", "123.456", "9007199254740993", "-1.5e-300", "4.35e+22", "1e100", "33554432.5", "0.000001234"} {
		f := must(strconv.ParseFloat(in, 64))
		v.Numbers = append(v.Numbers, numVec{"float64", in, string(must(json.Marshal(f)))})
	}
	for _, in := range []string{"0", "-0", "0.1", "1.5", "16777217", "3.4028235e38", "1e-7", "1e-6", "1.17549435e-38",
		"1e21", "123456.79", "0.3", "1e-45", "65504"} {
		f := float32(must(strconv.ParseFloat(in, 32)))
		v.Numbers = append(v.Numbers, numVec{"float32", in, string(must(json.Marshal(f)))})
	}
	for _, in := range []string{"0", "-1", "9007199254740993", "9223372036854775807", "-9223372036854775808"} {
		v.Numbers = append(v.Numbers, numVec{"int64", in, string(must(json.Marshal(must(strconv.ParseInt(in, 10, 64)))))})
	}
	v.Numbers = append(v.Numbers, numVec{"uint64", "18446744073709551615", string(must(json.Marshal(uint64(18446744073709551615))))})
	for _, in := range []string{"2026-12-04T01:02:03Z", "2026-12-04T01:02:03.100Z", "2026-12-04T01:02:03.123456789+08:00",
		"2026-12-04T01:02:03.000000001-05:30", "2026-12-04T01:02:03+00:00", "2026-12-04T01:02:03.5-00:00",
		"0001-01-01T00:00:00Z", "1999-12-31T23:59:59.999Z", "2026-02-03T04:05:06.120+01:00"} {
		tm := must(time.Parse(time.RFC3339Nano, in))
		v.Times = append(v.Times, inOut{in, string(must(json.Marshal(tm)))})
	}
	for _, in := range []string{
		`{"b":1,"a":2,"é":3,"Z":4,"10":5,"9":6,"\uffff":7,"😀":8,"<x>":9,"":10,"a&b":11}`,
		`{}`,
	} {
		var m map[string]int
		must(0, json.Unmarshal([]byte(in), &m))
		v.Maps = append(v.Maps, textVec{in, string(must(json.Marshal(m))), trimNL(marshalNoHTML(m, "", ""))})
	}
	for _, in := range []string{
		`{"z": 1, "a": [1, 2, {"<": "&"}], "s": "` + "\u2028\u2029" + ` x"}`,
		`[ "A\/", 1.50, -0, 1E2, true, null ]`,
		`"a>b"`,
		` 12 `,
	} {
		v.Compact = append(v.Compact, textVec{in, string(must(json.Marshal(json.RawMessage(in)))), trimNL(marshalNoHTML(json.RawMessage(in), "", ""))})
	}
	structs := []struct{ name, in string }{
		{"zero", `{}`},
		{"full", `{"s":"<b>&é` + "\u2028" + `","so":"x","i":-3,"io":4,"i64":9223372036854775807,"u64":18446744073709551615,` +
			`"f":0.1,"fo":1e21,"f32":0.1,"b":true,"bo":true,"p":"p","po":"po","pi":0,"sl":["a","<"],"slo":["b"],"slz":["c"],` +
			`"m":{"b":1,"a":2},"mo":{"x":1},"ma":{"y":{"b":1,"a":[1,"x",null]},"x":true},"any":{"z":[1.5,"s"],"a":null},"anyo":"x",` +
			`"raw":{"k":"<v>","a":[1,2]},"rawo":[true],"t":"2026-12-04T01:02:03.123456789+08:00","to":"2026-12-04T01:02:03Z",` +
			`"tz":"2026-12-04T01:02:03.5Z","d":1500000000,"by":"AAEC/w==","str":"42","in":{"a":"x","b":1},"inp":{"a":"y"},` +
			`"ins":[{"a":"z","b":2},{"a":""}],"inz":{"a":"q"},"e1":"e","e2":7,"Untagged":"u","-":"dash"}`},
		{"empty-not-nil", `{"sl":[],"slo":[],"slz":[],"m":{},"mo":{},"ma":{},"po":"","pi":0,"by":"","rawo":null,"anyo":null,"inp":null,"ins":[],"fo":-0}`},
		{"case-insensitive-keys", `{"S":"upper","IO":5,"E1":"emb","untagged":"lower"}`},
	}
	for _, s := range structs {
		var x vecAll
		must(0, json.Unmarshal([]byte(s.in), &x))
		v.Structs = append(v.Structs, structVec{Name: s.name, In: s.in, Marshal: string(must(json.Marshal(x))),
			Indent: string(must(json.MarshalIndent(x, "", "  "))), IndentPrefix: string(must(json.MarshalIndent(x, ">", "\t"))),
			EncoderNoHTML: marshalNoHTML(x, "", "  ")})
	}
	v.Cases = append(v.Cases,
		decodeCase[vecStrOpt]("vecStrOpt", `{"i":"5","p":"6","pp":7,"b":"true","f":"1.5","s":"\"<x>\"","d":"5","u":"200"}`),
		decodeCase[vecStrOpt]("vecStrOpt", `{"p":null,"pp":null}`),
		decodeCase[decInt]("decInt", `{"n":1e2}`),
		decodeCase[decInt]("decInt", `{"n":1.0}`),
		decodeCase[decInt]("decInt", `{"n":-0}`),
		decodeCase[decInt]("decInt", `{"n":9223372036854775808}`),
		decodeCase[decInt]("decInt", `{"n":-9223372036854775808}`),
		decodeCase[decUint]("decUint", `{"n":-1}`),
		decodeCase[decUint]("decUint", `{"n":18446744073709551616}`),
		decodeCase[decUint]("decUint", `{"n":18446744073709551615}`),
		decodeCase[decF64]("decF64", `{"f":1e400}`),
		decodeCase[decF64]("decF64", `{"f":-0}`),
		decodeCase[decF64]("decF64", `{"f":1E2}`),
		decodeCase[decF32]("decF32", `{"f":1e39}`),
		decodeCase[decF32]("decF32", `{"f":3.4028235e38}`),
		decodeCase[decF32]("decF32", `{"f":0.1}`),
		decodeCase[decMerge]("decMerge", `{"a":{"x":1},"a":{"y":2},"p":{"x":1},"p":{"y":2},"m":{"a":1},"m":{"b":2},"l":[1,2],"l":[3]}`),
		decodeCase[decMerge]("decMerge", `{"p":{"x":1},"p":null,"m":{"a":null}}`),
		decodeCase[decMerge]("decMerge", `{"s":[{"x":1},{"x":2}],"s":[{"y":3}],"ms":{"k":{"x":1}},"ms":{"k":{"y":2},"j":null}}`),
		decodeCase[map[string]int]("mapInt", `{"a":null,"b":1}`),
		decodeCase[decStr]("decStr", `{"n":5}`),
		decodeCase[decStr]("decStr", `{"n":" 1"}`),
		decodeCase[decStr]("decStr", `{"n":"1 "}`),
		decodeCase[decStr]("decStr", `{"n":null}`),
		decodeCase[decStr]("decStr", `{"n":"12","s":"\"x\""}`),
		decodeCase[decStr]("decStr", `{"s":"x"}`),
		decodeCase[decTime]("decTime", `{"t":"2023-02-30T00:00:00Z"}`),
		decodeCase[decTime]("decTime", `{"t":"2024-02-29T00:00:00Z"}`),
		decodeCase[decTime]("decTime", `{"t":"2026-12-04T24:00:00Z"}`),
		decodeCase[decTime]("decTime", `{"t":"2026-12-04T23:59:60Z"}`),
		decodeCase[decTime]("decTime", `{"t":"2026-12-04T01:02:03+24:00"}`),
		decodeCase[decTime]("decTime", `{"t":"2026-13-01T00:00:00Z"}`),
		decodeCase[decTime]("decTime", `{"t":"2026-12-04T01:02:03.1234567891Z"}`),
		decodeCase[decFold]("decFold", `{"\u017f":7}`),
		decodeCase[decFold]("decFold", `{"\u212a":8}`),
		decodeCase[decFold]("decFold", `{"\u0130":9}`),
		decodeCase[decFold]("decFold", `{"S":1,"s":2}`),
		decodeCase[decFold]("decFold", `{"s":2,"S":1}`),
		decodeCase[decBytes]("decBytes", `{"b":"AAEC\n/w=="}`),
		decodeCase[decBytes]("decBytes", `{"b":"AAEC/w"}`),
		decodeCase[decZT]("decZT", `{}`),
		decodeCase[decZT]("decZT", `{"w":{"t":"0001-01-01T00:00:00Z"},"tt":"0001-01-01T00:00:00Z","a":["0001-01-01T00:00:00Z"]}`),
		decodeCase[decZT]("decZT", `{"w":{"t":"0001-01-01T01:00:00+01:00"},"tt":"0001-01-01T01:00:00+01:00","a":["0001-01-01T01:00:00+01:00"]}`),
		decodeCase[decZT]("decZT", `{"w":{"t":"0001-01-01T00:00:00+00:00"},"tt":"0001-01-01T00:00:00+00:00","a":["0001-01-01T00:00:00+00:00"]}`),
		indentCase(`[1 2]`),
		indentCase(``),
		indentCase(" {\"a\":[1,{}]} \n"),
	)
	over := 3.5e38
	if _, err := json.Marshal(float32(over)); err != nil {
		v.Cases = append(v.Cases, caseVec{Type: "float32-encode", In: "3.5e38", Out: err.Error(), Error: true})
	}
	v.Floats = floatVectors()
	return v
}

func encodeVectors() []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(build()); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

// TestGoJSONVectorsAreCurrent: the committed vector file is what this Go
// toolchain's encoding/json writes for the cases above.
func TestGoJSONVectorsAreCurrent(t *testing.T) {
	want := encodeVectors()
	if os.Getenv("PF_WRITE_GOJSON_VECTORS") == "1" {
		if err := os.MkdirAll(filepath.Dir(vecPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(vecPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, regen)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("conformance/tables/gojson-vectors.json is stale: run %s", regen)
	}
}
