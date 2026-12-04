package b2gocompat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
	"unicode/utf8"
)

// vecPath is the pinned vector file (the test runs in conformance/go/b2gocompat).
var vecPath = filepath.Join("..", "..", "..", "conformance", "tables", "b2-gocompat-vectors.json")

const regen = "PF_WRITE_B2_GOCOMPAT_VECTORS=1 GOWORK=off go test ./conformance/go/b2gocompat (from the repository root)"

// sections maps a top-level key of the vector file to the function that
// builds its value; each primitive's _test.go file registers its own in init.
var sections = map[string]func(t *testing.T) any{}

func register(name string, build func(t *testing.T) any) {
	if _, dup := sections[name]; dup {
		panic("duplicate section " + name)
	}
	sections[name] = build
}

// gostr is a Go string written to JSON losslessly: valid UTF-8 as itself,
// each byte of an invalid sequence (utf8.DecodeRuneInString's RuneError of
// width 1) as the lone surrogate escape \udcXX.
type gostr string

func (s gostr) MarshalJSON() ([]byte, error) {
	b := []byte{'"'}
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(string(s[i:]))
		switch {
		case r == utf8.RuneError && w == 1:
			b = fmt.Appendf(b, `\udc%02x`, s[i])
		case r == '"' || r == '\\':
			b = append(b, '\\', byte(r))
		case r < 0x20 || r == 0x7f:
			b = fmt.Appendf(b, `\u%04x`, r)
		default:
			b = append(b, s[i:i+w]...)
		}
		i += w
	}
	return append(b, '"'), nil
}

func gostrs(list []string) []gostr {
	out := make([]gostr, len(list))
	for i, s := range list {
		out[i] = gostr(s)
	}
	return out
}

// newRand is the fixed-seed source every randomized input list draws from.
func newRand(salt uint64) *rand.Rand {
	return rand.New(rand.NewPCG(0x286b2, salt))
}

// randString draws n bytes from alphabet.
func randString(r *rand.Rand, alphabet string, n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = alphabet[r.IntN(len(alphabet))]
	}
	return string(b)
}

// randRunes draws n runes from alphabet (a UTF-8 string).
func randRunes(r *rand.Rand, alphabet []rune, n int) string {
	b := make([]rune, n)
	for i := range b {
		b[i] = alphabet[r.IntN(len(alphabet))]
	}
	return string(b)
}

// dedup keeps the first occurrence of each string.
func dedup(list []string) []string {
	seen := map[string]bool{}
	out := list[:0:0]
	for _, s := range list {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func encodeVectors(t *testing.T) []byte {
	doc := map[string]any{}
	for name, build := range sections {
		doc[name] = build(t)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// generated lists every file this package writes: the vector file, and the
// Go Unicode tables packages/pf-core/src/config/go/text.ts embeds.
var generated = []struct {
	path  string
	build func(t *testing.T) []byte
}{
	{vecPath, encodeVectors},
	{unicodeTSPath, func(*testing.T) []byte { return unicodeGoTS() }},
}

// TestB2GoCompatVectorsAreCurrent: each generated file is what this Go
// toolchain answers for the inputs the sections list.
func TestB2GoCompatVectorsAreCurrent(t *testing.T) {
	for _, g := range generated {
		want := g.build(t)
		if os.Getenv("PF_WRITE_B2_GOCOMPAT_VECTORS") == "1" {
			if err := os.MkdirAll(filepath.Dir(g.path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(g.path, want, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		got, err := os.ReadFile(g.path)
		if err != nil {
			t.Fatalf("%v (write it: %s)", err, regen)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("%s is stale: run %s", filepath.ToSlash(g.path[len("../../../"):]), regen)
		}
	}
}
