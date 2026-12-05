package yamlvec

import (
	"bytes"
)

// rng is splitmix64: hand-written so the corpus never changes with the Go
// version (math/rand's streams are not a compatibility promise).
type rng struct{ s uint64 }

func newRNG(seed uint64) *rng { return &rng{seed} }

func (r *rng) next() uint64 {
	r.s += 0x9e3779b97f4a7c15
	z := r.s
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

// intn is a value in [0, n).
func (r *rng) intn(n int) int {
	if n <= 0 {
		return 0
	}
	return int(r.next() % uint64(n))
}

func (r *rng) pick(s []string) string { return s[r.intn(len(s))] }

// mutationBytes are the bytes a mutation inserts or writes.
var mutationBytes = []byte(":- \t\"'\n[]{},&*!|>#?%@`")

// window is b, or a line-aligned slice of about size bytes of it when b is
// longer.
func window(r *rng, b []byte, size int) []byte {
	if len(b) <= size {
		return b
	}
	start := r.intn(len(b) - size/2)
	if i := bytes.LastIndexByte(b[:start], '\n'); i >= 0 {
		start = i + 1
	} else {
		start = 0
	}
	end := start + size
	if end > len(b) {
		end = len(b)
	}
	if i := bytes.IndexByte(b[end:], '\n'); i >= 0 && i < size/4 {
		end += i + 1
	}
	return b[start:end]
}

func splitLines(b []byte) [][]byte {
	lines := bytes.SplitAfter(b, []byte("\n"))
	if len(lines) > 0 && len(lines[len(lines)-1]) == 0 {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// mutate applies n random mutations to a copy of b: delete, insert or
// replace one byte, swap two lines, change a line's indentation, duplicate
// a line.
func mutate(r *rng, b []byte, n int) []byte {
	out := append([]byte(nil), b...)
	for i := 0; i < n; i++ {
		out = mutateOnce(r, out)
	}
	return out
}

func mutateOnce(r *rng, b []byte) []byte {
	switch r.intn(6) {
	case 0: // delete a byte
		if len(b) == 0 {
			return b
		}
		p := r.intn(len(b))
		return append(append([]byte(nil), b[:p]...), b[p+1:]...)
	case 1: // insert a byte
		p := r.intn(len(b) + 1)
		c := mutationBytes[r.intn(len(mutationBytes))]
		out := append([]byte(nil), b[:p]...)
		out = append(out, c)
		return append(out, b[p:]...)
	case 2: // replace a byte
		if len(b) == 0 {
			return b
		}
		out := append([]byte(nil), b...)
		out[r.intn(len(out))] = mutationBytes[r.intn(len(mutationBytes))]
		return out
	case 3: // swap two lines
		lines := splitLines(b)
		if len(lines) < 2 {
			return b
		}
		i, j := r.intn(len(lines)), r.intn(len(lines))
		lines[i], lines[j] = lines[j], lines[i]
		return bytes.Join(lines, nil)
	case 4: // change a line's indentation
		lines := splitLines(b)
		if len(lines) == 0 {
			return b
		}
		i := r.intn(len(lines))
		l := lines[i]
		trimmed := bytes.TrimLeft(l, " \t")
		indent := len(l) - len(trimmed)
		var ind []byte
		switch r.intn(4) {
		case 0:
			ind = bytes.Repeat([]byte(" "), indent+1+r.intn(2))
		case 1:
			if indent > 0 {
				ind = bytes.Repeat([]byte(" "), indent-1)
			}
		case 2:
			ind = append([]byte("\t"), l[:indent]...)
		default:
			ind = bytes.Repeat([]byte(" "), r.intn(8))
		}
		lines[i] = append(ind, trimmed...)
		return bytes.Join(lines, nil)
	default: // duplicate a line
		lines := splitLines(b)
		if len(lines) == 0 {
			return b
		}
		i := r.intn(len(lines))
		l := append([]byte(nil), lines[i]...)
		if len(l) == 0 || l[len(l)-1] != '\n' {
			l = append(l, '\n')
		}
		out := make([][]byte, 0, len(lines)+1)
		out = append(out, lines[:i+1]...)
		out = append(out, l)
		out = append(out, lines[i+1:]...)
		return bytes.Join(out, nil)
	}
}
