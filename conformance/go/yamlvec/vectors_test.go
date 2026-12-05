package yamlvec

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

// vecPath is the pinned vector file (the test runs in conformance/go/yamlvec).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "yaml-vectors.json")

// repoRoot is the repository root, seen from this package's directory.
var repoRoot = filepath.Join("..", "..", "..")

const regen = "PF_WRITE_YAML_VECTORS=1 GOWORK=off go test ./conformance/go/yamlvec (from the repository root)"

// maxFileSize bounds the vector file; mutation records stop being added
// once the file would grow past it.
const maxFileSize = 3_000_000

// maxMutRecord bounds one mutation record (smaller records leave room for
// more inputs).
const maxMutRecord = 1400

func init() {
	// The vectors must not depend on the machine's zone: a timestamp whose
	// offset matches the Local zone takes the Local location in time.Parse.
	// Pin Local to a UTC zone (a container's usual Local).
	time.Local = time.FixedZone("UTC", 0)
}

// record is one input and everything yaml.v3 made of it. The TS replay
// test (packages/pf-core/test/yaml-vectors.test.ts) builds the same record
// from the TS port and compares field by field.
type record struct {
	Class string `json:"class"`
	Name  string `json:"name"`
	In    string `json:"in"`
	// Dec: the Decoder's Decode(&node) results, at most 4, ending at
	// "EOF" or the first error/panic.
	Dec []any `json:"dec"`
	// Un: Unmarshal into a yaml.Node.
	Un any `json:"un"`
	// Sc: per distinct (Tag, Style, Value) scalar of Un's tree, in
	// pre-order (at most 64): Node.Decode into int, bool, string, float64.
	Sc [][4]any `json:"sc"`
	// St, Ms, If: Unmarshal into struct{ Contract int }, a
	// map[string]interface{} and an interface{}.
	St any `json:"st"`
	Ms any `json:"ms"`
	If any `json:"if"`
}

type contractDoc struct {
	Contract int `yaml:"contract"`
}

// encodeNode is the node encoding: [Kind, Style, Tag, Value, Anchor,
// alias, HeadComment, LineComment, FootComment, Line, Column, content].
func encodeNode(n *yaml.Node) []any {
	var alias any
	if n.Alias != nil {
		alias = []int{n.Alias.Line, n.Alias.Column}
	}
	content := make([]any, 0, len(n.Content))
	for _, c := range n.Content {
		content = append(content, encodeNode(c))
	}
	return []any{n.Kind, n.Style, n.Tag, n.Value, n.Anchor, alias, n.HeadComment, n.LineComment, n.FootComment, n.Line, n.Column, content}
}

func errValue(err error) any { return map[string]any{"err": err.Error()} }

func panicValue(p any) any { return map[string]any{"panic": fmt.Sprint(p)} }

// typed is a Go value with its dynamic type kept (JSON alone would merge
// int and float64).
func typed(v any) any {
	switch v := v.(type) {
	case nil:
		return nil
	case bool:
		return map[string]any{"b": v}
	case int:
		return map[string]any{"i": strconv.FormatInt(int64(v), 10)}
	case int64:
		return map[string]any{"i": strconv.FormatInt(v, 10)}
	case uint64:
		return map[string]any{"u": strconv.FormatUint(v, 10)}
	case float64:
		if math.IsNaN(v) {
			return map[string]any{"f": "NaN"}
		}
		return map[string]any{"f": fmt.Sprintf("%016x", math.Float64bits(v))}
	case string:
		return map[string]any{"s": v}
	case time.Time:
		loc := "Fixed:" + v.Location().String()
		switch v.Location() {
		case time.UTC:
			loc = "UTC"
		case time.Local:
			loc = "Local"
		}
		return map[string]any{"t": v.Format(time.RFC3339Nano), "loc": loc}
	case []any:
		out := make([]any, 0, len(v))
		for _, e := range v {
			out = append(out, typed(e))
		}
		return map[string]any{"a": out}
	case map[string]any:
		if v == nil {
			return nil
		}
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := make([]any, 0, len(v))
		for _, k := range keys {
			out = append(out, []any{k, typed(v[k])})
		}
		return map[string]any{"m": out}
	case map[any]any:
		// sorted by the JSON of the typed key, then of the typed value
		// (NaN keys tie, and Go's map order is random)
		type kv struct {
			key, val []byte
			k, v     any
		}
		var kvs []kv
		for k, e := range v {
			tk, te := typed(k), typed(e)
			b, err := json.Marshal(tk)
			if err != nil {
				panic(err)
			}
			bv, err := json.Marshal(te)
			if err != nil {
				panic(err)
			}
			kvs = append(kvs, kv{b, bv, tk, te})
		}
		sort.Slice(kvs, func(i, j int) bool {
			if c := bytes.Compare(kvs[i].key, kvs[j].key); c != 0 {
				return c < 0
			}
			return bytes.Compare(kvs[i].val, kvs[j].val) < 0
		})
		out := make([]any, 0, len(kvs))
		for _, e := range kvs {
			out = append(out, []any{e.k, e.v})
		}
		return map[string]any{"M": out}
	}
	return map[string]any{"other": fmt.Sprintf("%T %v", v, v)}
}

// decodeOne is one Decoder.Decode into a fresh Node.
func decodeOne(dec *yaml.Decoder) (res any, stop bool) {
	defer func() {
		if p := recover(); p != nil {
			res, stop = panicValue(p), true
		}
	}()
	var node yaml.Node
	err := dec.Decode(&node)
	if errors.Is(err, io.EOF) {
		return "EOF", true
	}
	if err != nil {
		return errValue(err), true
	}
	return encodeNode(&node), false
}

func decodeSeq(in []byte) []any {
	dec := yaml.NewDecoder(bytes.NewReader(in))
	out := []any{}
	for i := 0; i < 4; i++ {
		res, stop := decodeOne(dec)
		out = append(out, res)
		if stop {
			break
		}
	}
	return out
}

func unmarshalNode(in []byte) (res any, n *yaml.Node) {
	defer func() {
		if p := recover(); p != nil {
			res, n = panicValue(p), nil
		}
	}()
	var node yaml.Node
	if err := yaml.Unmarshal(in, &node); err != nil {
		return errValue(err), nil
	}
	return encodeNode(&node), &node
}

// nodeDecode is n.Decode into a fresh T.
func nodeDecode[T any](n *yaml.Node) (res any) {
	defer func() {
		if p := recover(); p != nil {
			res = panicValue(p)
		}
	}()
	var v T
	if err := n.Decode(&v); err != nil {
		return errValue(err)
	}
	return map[string]any{"v": typed(v)}
}

func scalars(root *yaml.Node) [][4]any {
	out := [][4]any{}
	if root == nil {
		return out
	}
	type key struct {
		tag   string
		style yaml.Style
		value string
	}
	seen := map[key]bool{}
	stack := []*yaml.Node{root}
	for len(stack) > 0 && len(out) < 64 {
		n := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		for i := len(n.Content) - 1; i >= 0; i-- {
			stack = append(stack, n.Content[i])
		}
		if n.Kind != yaml.ScalarNode {
			continue
		}
		k := key{n.Tag, n.Style, n.Value}
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, [4]any{nodeDecode[int](n), nodeDecode[bool](n), nodeDecode[string](n), nodeDecode[float64](n)})
	}
	return out
}

func unmarshalInto[T any](in []byte, value func(*T) any) (res any) {
	defer func() {
		if p := recover(); p != nil {
			res = panicValue(p)
		}
	}()
	var v T
	if err := yaml.Unmarshal(in, &v); err != nil {
		return errValue(err)
	}
	return map[string]any{"v": value(&v)}
}

// compute is the record of one input (class and name left to the caller).
func compute(in []byte) record {
	r := record{In: base64.StdEncoding.EncodeToString(in)}
	r.Dec = decodeSeq(in)
	var root *yaml.Node
	r.Un, root = unmarshalNode(in)
	r.Sc = scalars(root)
	r.St = unmarshalInto(in, func(v *contractDoc) any { return typed(v.Contract) })
	r.Ms = unmarshalInto(in, func(v *map[string]any) any { return typed(*v) })
	r.If = unmarshalInto(in, func(v *any) any { return typed(*v) })
	return r
}

func encodeRecord(r record) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// outputKey identifies a record's outputs (everything but class, name, in).
func outputKey(line []byte) [32]byte {
	var r record
	if err := json.Unmarshal(line, &r); err != nil {
		panic(err)
	}
	r.Class, r.Name, r.In = "", "", ""
	return sha256.Sum256(encodeRecord(r))
}

// writeRecords lays out the file: one record per line, then (in the
// pinned file) one typed vector per line.
func writeRecords(lines, typed [][]byte) []byte {
	var buf bytes.Buffer
	buf.WriteString("{\"records\":[\n")
	for i, l := range lines {
		if i > 0 {
			buf.WriteString(",\n")
		}
		buf.Write(l)
	}
	buf.WriteString("\n]")
	if typed != nil {
		buf.WriteString(",\n\"typed\":[\n")
		for i, l := range typed {
			if i > 0 {
				buf.WriteString(",\n")
			}
			buf.Write(l)
		}
		buf.WriteString("\n]")
	}
	buf.WriteString("}\n")
	return buf.Bytes()
}

// encodeTyped is one typed vector's line.
func encodeTyped(tv typedVec) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(tv); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// input is one corpus entry.
type input struct {
	class, name string
	in          []byte
}

// repoCorpus: every *.yaml file and every Markdown frontmatter block under
// workflows/ and internal/common/workflow/testdata/, by repo-relative path.
func repoCorpus() []input {
	var out []input
	for _, dir := range []string{"workflows", filepath.Join("internal", "common", "workflow", "testdata")} {
		root := filepath.Join(repoRoot, dir)
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			rel, err := filepath.Rel(repoRoot, path)
			if err != nil {
				return err
			}
			rel = filepath.ToSlash(rel)
			switch {
			case strings.HasSuffix(path, ".yaml"):
				b, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				out = append(out, input{"repo", rel, b})
			case strings.HasSuffix(path, ".md"):
				b, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				if fm, ok := frontmatter(b); ok {
					out = append(out, input{"repo", rel + "#frontmatter", fm})
				}
			}
			return nil
		})
		if err != nil {
			panic(err)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].name < out[j].name })
	return out
}

// frontmatter is the text between a leading `---` line and the next
// "\n---" (its final newline kept).
func frontmatter(b []byte) ([]byte, bool) {
	var rest []byte
	switch {
	case bytes.HasPrefix(b, []byte("---\n")):
		rest = b[4:]
	case bytes.HasPrefix(b, []byte("---\r\n")):
		rest = b[5:]
	default:
		return nil, false
	}
	i := bytes.Index(rest, []byte("\n---"))
	if i < 0 {
		return nil, false
	}
	return rest[:i+1], true
}

// build computes every record of the pinned file.
func build() []byte {
	hand := handCorpus()
	repo := repoCorpus()
	var lines [][]byte
	size := 0
	var typedLines [][]byte
	for _, tv := range typedVectors() {
		l := encodeTyped(tv)
		typedLines = append(typedLines, l)
		size += len(l) + 2
	}
	seenNames := map[string]int{}
	add := func(in input) []byte {
		r := compute(in.in)
		r.Class = in.class
		name := in.name
		if c := seenNames[name]; c > 0 {
			name = fmt.Sprintf("%s#%d", name, c)
		}
		seenNames[in.name]++
		r.Name = name
		return encodeRecord(r)
	}
	for _, in := range hand {
		l := add(in)
		lines = append(lines, l)
		size += len(l) + 2
	}
	for _, in := range repo {
		l := add(in)
		lines = append(lines, l)
		size += len(l) + 2
	}
	bases := make([][]byte, 0, len(hand)+len(repo))
	for _, in := range append(hand, repo...) {
		if len(in.in) > 0 && len(in.in) <= 64<<10 {
			bases = append(bases, in.in)
		}
	}
	rng := newRNG(0x5eed_1a3a)
	seenOut := map[[32]byte]bool{}
	seenIn := map[string]bool{}
	for _, in := range append(hand, repo...) {
		seenIn[string(in.in)] = true
	}
	kept := 0
	for attempt := 0; attempt < 40000 && kept < 4000; attempt++ {
		base := window(rng, bases[rng.intn(len(bases))], 110)
		m := mutate(rng, base, 1+rng.intn(2))
		if seenIn[string(m)] {
			continue
		}
		seenIn[string(m)] = true
		r := compute(m)
		r.Class = "mut"
		r.Name = fmt.Sprintf("mut-%d", attempt)
		l := encodeRecord(r)
		k := outputKey(l)
		if seenOut[k] || len(l) > maxMutRecord {
			continue
		}
		if size+len(l)+2 > maxFileSize {
			continue
		}
		seenOut[k] = true
		lines = append(lines, l)
		size += len(l) + 2
		kept++
	}
	return writeRecords(lines, typedLines)
}

// TestYAMLVectorsAreCurrent: the committed vector file is what yaml.v3
// v3.0.1 makes of the corpus.
func TestYAMLVectorsAreCurrent(t *testing.T) {
	want := build()
	if os.Getenv("PF_WRITE_YAML_VECTORS") == "1" {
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
		t.Fatalf("conformance/tables/yaml-vectors.json is stale: run %s", regen)
	}
}
