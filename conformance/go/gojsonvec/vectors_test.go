package gojsonvec

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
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

type vectors struct {
	Comment string      `json:"comment"`
	Go      string      `json:"go"`
	Strings []strVec    `json:"strings"`
	Numbers []numVec    `json:"numbers"`
	Times   []inOut     `json:"times"`
	Maps    []textVec   `json:"maps"`
	Compact []textVec   `json:"compact"`
	Structs []structVec `json:"structs"`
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
