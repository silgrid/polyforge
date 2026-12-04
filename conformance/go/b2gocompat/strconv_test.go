package b2gocompat

import (
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
	"testing"
)

// The strconv sections (packages/pf-core/src/config/go/strconv.ts):
// atoi = strconv.Atoi, parse_float = strconv.ParseFloat(s, 64) with the
// IEEE bits of the value, parse_bool = strconv.ParseBool. ok is err == nil.

func init() {
	register("atoi", func(*testing.T) any { return atoiVectors() })
	register("parse_float", func(*testing.T) any { return parseFloatVectors() })
	register("parse_bool", func(*testing.T) any { return parseBoolVectors() })
}

type atoiVec struct {
	In  gostr  `json:"in"`
	OK  bool   `json:"ok"`
	Out string `json:"out"`
}

type floatVec struct {
	In   gostr  `json:"in"`
	OK   bool   `json:"ok"`
	Bits string `json:"bits"`
	NaN  bool   `json:"nan,omitempty"`
}

type boolVec struct {
	In  gostr `json:"in"`
	OK  bool  `json:"ok"`
	Out bool  `json:"out"`
}

var atoiInputs = []string{
	"", "0", "-0", "+0", "00", "007", "-007", "1", "-1", "+1", "+", "-", "++1", "--1", "+-1", "-+1",
	"12345", "-12345", " 1", "1 ", "\t1", "1\n", "1_000", "1__0", "_1", "1_", "0x10", "0X10", "0b1", "0o7",
	"1e3", "1.0", "1.", ".1", "1,000", "١", "１", "1\x00", "\xff", "1\xff", "9a", "a9",
	"9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809",
	"+9223372036854775807", "+9223372036854775808", "18446744073709551615", "18446744073709551616",
	"99999999999999999999999999", "-99999999999999999999999999",
	"922337203685477580", "-922337203685477580", "999999999999999999", "-999999999999999999",
	"1000000000000000000", "-1000000000000000000", "9007199254740991", "9007199254740992", "9007199254740993",
	"-9007199254740993", "0000000000000000000000001", "-0000000000000000000000001", "+0000000000000000009223372036854775807",
	"0000000000000000009223372036854775808", "123456789012345678", "1234567890123456789", "12345678901234567890",
	"-123456789012345678", "-1234567890123456789", "00000000000000000_1", "000000000000000000a",
	"2147483647", "2147483648", "-2147483648", "-2147483649", "4294967296",
}

func atoiVectors() []atoiVec {
	in := append([]string{}, atoiInputs...)
	r := newRand(1)
	for range 400 {
		in = append(in, randString(r, "0123456789", 1+r.IntN(22)))
	}
	for range 200 {
		in = append(in, randString(r, "+-0123456789_ ax.", r.IntN(8)))
	}
	for range 100 {
		in = append(in, randString(r, "+-", 1)+randString(r, "0123456789", 1+r.IntN(21)))
	}
	for range 60 {
		n := int64(r.Uint64())
		in = append(in, strconv.FormatInt(n, 10), strconv.FormatInt(n>>uint(r.IntN(63)), 10))
	}
	var out []atoiVec
	for _, s := range dedup(in) {
		n, err := strconv.Atoi(s)
		v := atoiVec{In: gostr(s), OK: err == nil}
		if err == nil {
			v.Out = strconv.Itoa(n)
		}
		out = append(out, v)
	}
	return out
}

var floatInputs = []string{
	"", "0", "-0", "+0", "0.0", "-0.0", "00", "1", "-1", "+1", "1.", ".5", ".", "-.", "+.", "-.5", "+.5", "..5", "1..",
	"1.5.", "1e", "1e+", "1e-", "1e5", "1E5", "1e+5", "1e-5", "1e05", "1.5e1", ".5e1", "5.e1", ".e1", "e1", "E1",
	"1e1.5", "1ee1", "1e+-1", "1_000", "1__000", "_1000", "1000_", "1_000.5", "1_000.5_5", "1._5", "1_.5", "1.5_",
	"1e1_0", "1e_10", "1e10_", "1_e10", "0_1", "0x_1p0", "0x1_0p0", "0x_p0", "0x1p_0", "0x1p0_", "0_x1p0",
	"0x1p-2", "0x1.8p1", "0X1P+2", "0x1P-2", "0x1", "0x", "0x.", "0x.p1", "0xp1", "0x.8p1", "0x1.p1", "0x1.fffffffffffffp1023",
	"0x1.fffffffffffff8p1023", "0x1.fffffffffffff7p1023", "0x1p1023", "0x1p1024", "-0x1p1024", "0x1p-1022", "0x1p-1074",
	"0x1p-1075", "0x1.8p-1075", "0x1.0000000000001p-1075", "0x1p-1076", "0x0.0000000000001p-1022", "0x1.0000000000000801p0",
	"0x1.00000000000008p0", "0x1.00000000000018p0", "0x1.000000000000080000000001p0", "0xffffffffffffffffffffp0",
	"0x123456789abcdefABCDEFp-40", "0x0p0", "-0x0p0", "0x0.0p-999999", "0x1p99999999", "0x1p-99999999", "0x1e", "0x1e1",
	"0x1g", "0x1p", "0x1p+", "0x1pa", "1p1", "0b101", "0o17", "0x10p0x",
	"inf", "Inf", "INF", "+inf", "-inf", "+Inf", "-Inf", "infinity", "Infinity", "INFINITY", "+infinity", "-Infinity",
	"infin", "infinit", "infinityy", "infx", "in", "i", "nan", "NaN", "NAN", "nAn", "+nan", "-nan", "+NaN", "nanx", "na",
	"n", "-", "+", "++1", "--1", "+-1", " 1", "1 ", "\t1", "1\n", "1\x00", "\xff1", "1\xff", "１", "1,5", "1e1000x",
	"1e308", "1e309", "-1e309", "1.7976931348623157e308", "1.7976931348623158e308", "1.7976931348623159e308",
	"1.797693134862315708145274237317043567980705675258449965989174768031572607800285387605895586327668781715404589535143824642e308",
	"1.797693134862315708145274237317043567980705675258449965989174768031572607800285387605895586327668781715404589535143824643e308",
	"179769313486231580793728971405301e276", "179769313486231580793728971405302e276",
	"4.9e-324", "5e-324", "2.4703282292062327e-324", "2.4703282292062328e-324", "2.470328229206232720882e-324",
	"2.4703282292062327208828439643411068618252990130716238221279284125033775364e-324", "1e-323", "3e-324", "7.4e-324",
	"1e-400", "-1e-400", "1e-10000", "1e-100000", "1e10000", "1e100000", "0e10000000", "0e-10000000", "-0e99999",
	"2.2250738585072011e-308", "2.2250738585072012e-308", "2.2250738585072014e-308", "2.225073858507201136057409796709131975934819546351645648e-308",
	"0.1", "0.2", "0.3", "0.30000000000000004", "123456789012345678901234567890", "1.00000000000000011102230246251565404236316680908203125",
	"1.00000000000000011102230246251565404236316680908203124", "1.00000000000000011102230246251565404236316680908203126",
	"9007199254740993", "9007199254740992.5", "9007199254740993.0000000000000000000000000001", "4503599627370496.5",
	"4503599627370497.5", "100000000000000000000000", "1e23", "8.98846567431158e307", "0.000001", "1e-7", "1234.5678e-2",
	"3.141592653589793238462643383279502884197169399375105820974944592307816406286", "6.02214076e23", "-6.62607015e-34",
	"00000000000000000000000000000000000000001", "0.00000000000000000000000000000000000000001e41",
	"1000000000000000000000000000000000000000e-39", "1e+308", "1e-308", "123e-456", "123e456",
}

func floatVec64(s string) floatVec {
	f, err := strconv.ParseFloat(s, 64)
	v := floatVec{In: gostr(s), OK: err == nil}
	if err == nil {
		v.Bits = fmt.Sprintf("%016x", math.Float64bits(f))
		v.NaN = math.IsNaN(f)
	}
	return v
}

// midpoints returns the exact decimal halfway between f and the next float
// up (round-half-even decides), and the same nudged by one unit in a far
// digit either way.
func midpoints(f float64) []string {
	next := math.Nextafter(f, math.Inf(1))
	if math.IsInf(next, 0) {
		return nil
	}
	a := new(big.Float).SetPrec(2000).SetFloat64(f)
	b := new(big.Float).SetPrec(2000).SetFloat64(next)
	m := new(big.Float).SetPrec(2000).Add(a, b)
	m.Quo(m, big.NewFloat(2).SetPrec(2000))
	txt := m.Text('e', 1100)
	mant, exp, _ := strings.Cut(txt, "e")
	mant = strings.TrimRight(mant, "0")
	mant = strings.TrimSuffix(mant, ".")
	if !strings.Contains(mant, ".") {
		mant += "."
	}
	return []string{mant + "e" + exp, mant + "000000000000000000001e" + exp, nudgeDown(mant) + "e" + exp}
}

// nudgeDown subtracts one unit in the last place of a decimal mantissa
// string by appending nines after decrementing the last digit.
func nudgeDown(mant string) string {
	b := []byte(mant)
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == '.' {
			continue
		}
		if b[i] > '0' {
			b[i]--
			return string(b) + "9999999999999999999999"
		}
		b[i] = '9'
	}
	return mant
}

func parseFloatVectors() []floatVec {
	in := append([]string{}, floatInputs...)
	r := newRand(2)
	for range 300 {
		f := math.Float64frombits(r.Uint64())
		if math.IsNaN(f) || math.IsInf(f, 0) {
			continue
		}
		in = append(in,
			strconv.FormatFloat(f, 'g', -1, 64),
			strconv.FormatFloat(f, 'e', 16+r.IntN(30), 64),
			strconv.FormatFloat(f, 'x', -1, 64),
			strconv.FormatFloat(f, 'x', r.IntN(14), 64))
	}
	for range 200 {
		f := r.NormFloat64() * math.Pow(10, float64(r.IntN(40)-20))
		in = append(in, strconv.FormatFloat(f, 'g', -1, 64), strconv.FormatFloat(f, 'f', r.IntN(25), 64))
	}
	for range 15 {
		in = append(in, midpoints(math.Float64frombits(r.Uint64()>>1))...)
		in = append(in, midpoints(math.Float64frombits(r.Uint64()>>12))...) // denormals
	}
	in = append(in, midpoints(1)...)
	in = append(in, midpoints(math.MaxFloat64/2)...)
	in = append(in, midpoints(math.Nextafter(math.MaxFloat64, 0))...)
	in = append(in, midpoints(0)...)
	in = append(in, midpoints(math.SmallestNonzeroFloat64)...)
	for range 400 {
		in = append(in, randString(r, "0123456789._eE+-", 1+r.IntN(10)))
	}
	for range 300 {
		in = append(in, randString(r, "0x123456789abcdefp._+-", 1+r.IntN(12)))
	}
	for range 100 {
		in = append(in, "0x"+randString(r, "0123456789abcdefABCDEF._", 1+r.IntN(20))+"p"+randString(r, "+-0123456789", 1+r.IntN(5)))
	}
	for range 100 {
		in = append(in, randString(r, "infatyINFATY+-", 1+r.IntN(9)))
	}
	var out []floatVec
	for _, s := range dedup(in) {
		out = append(out, floatVec64(s))
	}
	return out
}

func parseBoolVectors() []boolVec {
	in := []string{
		"1", "t", "T", "true", "TRUE", "True", "0", "f", "F", "false", "FALSE", "False",
		"", "tRUE", "TRue", "yes", "no", "on", "off", "y", "n", "2", "-1", "01", "10", " true", "true ", "truee", "fals",
		"FaLsE", "\x00", "１", "ｔｒｕｅ", "t\x00", "\xfftrue",
	}
	r := newRand(3)
	for range 120 {
		in = append(in, randString(r, "tTrRuUeEfFaAlLsS01 ", 1+r.IntN(6)))
	}
	var out []boolVec
	for _, s := range dedup(in) {
		b, err := strconv.ParseBool(s)
		out = append(out, boolVec{In: gostr(s), OK: err == nil, Out: b})
	}
	return out
}
