package machinesignvec

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/machinesign"
)

var (
	vecPath   = filepath.Join("..", "..", "tables", "machinesign-vectors.json")
	tsVecPath = filepath.Join("..", "..", "tables", "machinesign-ts-vectors.json")
)

const regen = "PF_WRITE_B3_VECTORS=1 go test ./conformance/go/machinesignvec (from the repository root)"

type signVec struct {
	SeedHex      string `json:"seed_hex"`
	PublicHex    string `json:"public_hex"`
	PublicB64    string `json:"public_b64"`
	Method       string `json:"method"`
	PathB64      string `json:"path_b64"`
	BodyB64      string `json:"body_b64"`
	Timestamp    int64  `json:"timestamp,string"`
	MachineID    string `json:"machine_id"`
	Nonce        string `json:"nonce,omitempty"`
	CanonicalB64 string `json:"canonical_b64"`
	Signature    string `json:"signature"`
}

type verifyVec struct {
	Name      string `json:"name"`
	PublicHex string `json:"public_hex"`
	NowMs     int64  `json:"now_ms,string"`
	Method    string `json:"method"`
	PathB64   string `json:"path_b64"`
	BodyB64   string `json:"body_b64"`
	Timestamp int64  `json:"timestamp,string"`
	MachineID string `json:"machine_id"`
	Nonce     string `json:"nonce,omitempty"`
	Signature string `json:"signature"`
	Want      bool   `json:"want"`
}

type tsVec struct {
	NowMs     int64 `json:"now_ms,string"`
	Timestamp int64 `json:"timestamp,string"`
	Want      bool  `json:"want"`
}

type replayStep struct {
	AtMs      int64  `json:"at_ms,string"`
	Bucket    string `json:"bucket"`
	Signature string `json:"signature"`
	Want      int    `json:"want"`
}

type describeVec struct {
	Method    string `json:"method"`
	Path      string `json:"path"`
	MachineID string `json:"machine_id"`
	Want      string `json:"want"`
}

type constants struct {
	HeaderMachineID  string `json:"header_machine_id"`
	HeaderTimestamp  string `json:"header_timestamp"`
	HeaderSignature  string `json:"header_signature"`
	HeaderNonce      string `json:"header_nonce"`
	NonceLen         int    `json:"nonce_len"`
	Window           int    `json:"window"`
	ReplayQuota      int    `json:"replay_quota"`
	ReplayTTLSeconds int    `json:"replay_ttl_seconds"`
	ReplayFresh      int    `json:"replay_fresh"`
	ReplayDuplicate  int    `json:"replay_duplicate"`
	ReplayOverQuota  int    `json:"replay_over_quota"`
}

type file struct {
	Comment   string        `json:"comment"`
	Constants constants     `json:"constants"`
	Sign      []signVec     `json:"sign"`
	Verify    []verifyVec   `json:"verify"`
	Window    []tsVec       `json:"window"`
	Replay    []replayStep  `json:"replay"`
	Describe  []describeVec `json:"describe"`
}

// seed answers a fixed 32-byte seed: sha256 of a label.
func seed(label string) []byte {
	s := sha256.Sum256([]byte("pf286-b3-machinesign-" + label))
	return s[:]
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

type req struct {
	method, path string
	body         []byte
	ts           int64
	machineID    string
	nonce        string
}

func requests() []req {
	big := bytes.Repeat([]byte(`{"live_wi_ids":["wi_1","wi_2"],"note":"<&>"}`), 300)
	bin := make([]byte, 256)
	for i := range bin {
		bin[i] = byte(i)
	}
	return []req{
		{"POST", "/api/v1/machines/heartbeat", []byte(`{"machine_id":"m1"}`), 1_700_000_000, "m1", ""},
		{"GET", "/api/v1/machines/inbox", nil, 1_700_000_001, "m1", ""},
		{"GET", "/api/v1/machines/inbox", []byte{}, 1_700_000_001, "m1", ""},
		{"PATCH", "/api/v1/work-items/task#1/attrs", []byte(`{"key":"landing","value":{"a":1}}`), 1_764_800_000, "mach_7f3a", ""},
		{"POST", "/api/v1/leases/landing/acquire", big, 1_764_800_123, "m-é-ü", ""},
		{"DELETE", "/api/v1/x y/%zz", bin, 0, "", ""},
		{"POST", "/p", []byte("\n"), -1, "m", ""},
		{"POST", "/p", []byte("x"), 9_007_199_254_740_993, "m", ""},
		{"POST", "/p", []byte("x"), -9_223_372_036_854_775_808, "m", ""},
		{"get", "/中文/路径", []byte("😀"), 42, "机器", ""},
		{"POST", "/bytes/\xff\xfe", []byte("\xff"), 7, "m", ""},
		{"POST", "/api/v1/machines/heartbeat", []byte(`{"machine_id":"m1"}`), 1_700_000_000, "m1", "00112233445566778899aabbccddeeff"},
		{"POST", "/api/v1/work-items", []byte(`{"goal":"same"}`), 1_764_800_000, "mach_7f3a", "0123456789abcdef0123456789abcdef"},
		{"POST", "/api/v1/work-items", []byte(`{"goal":"same"}`), 1_764_800_000, "mach_7f3a", "fedcba9876543210fedcba9876543210"},
		{"GET", "/api/v1/machines/inbox", nil, 1_764_800_001, "m-é-ü", "ffffffffffffffffffffffffffffffff"},
	}
}

func TestMachinesignVectorsAreCurrent(t *testing.T) {
	f := file{
		Comment: "internal/common/machinesign over fixed Ed25519 seeds; times are unix milliseconds, int64s are strings; " + regen,
		Constants: constants{
			HeaderMachineID: machinesign.HeaderMachineID, HeaderTimestamp: machinesign.HeaderTimestamp,
			HeaderSignature: machinesign.HeaderSignature, HeaderNonce: machinesign.HeaderNonce,
			NonceLen: machinesign.NonceLen, Window: machinesign.Window,
			ReplayQuota: machinesign.ReplayQuota, ReplayTTLSeconds: int(machinesign.ReplayTTL / time.Second),
			ReplayFresh: int(machinesign.ReplayFresh), ReplayDuplicate: int(machinesign.ReplayDuplicate),
			ReplayOverQuota: int(machinesign.ReplayOverQuota),
		},
	}
	keys := []string{"a", "b", "c"}
	for i, r := range requests() {
		priv := ed25519.NewKeyFromSeed(seed(keys[i%len(keys)]))
		pub := priv.Public().(ed25519.PublicKey)
		f.Sign = append(f.Sign, signVec{
			SeedHex: hex.EncodeToString(priv.Seed()), PublicHex: hex.EncodeToString(pub), PublicB64: b64(pub),
			Method: r.method, PathB64: b64([]byte(r.path)), BodyB64: b64(r.body), Timestamp: r.ts, MachineID: r.machineID, Nonce: r.nonce,
			CanonicalB64: b64([]byte(machinesign.Canonical(r.method, r.path, r.body, r.ts, r.machineID, r.nonce))),
			Signature:    machinesign.Sign(priv, r.method, r.path, r.body, r.ts, r.machineID, r.nonce),
		})
	}

	// Verify: one signed request, then every way it can be refused.
	priv := ed25519.NewKeyFromSeed(seed("a"))
	pub := priv.Public().(ed25519.PublicKey)
	other := ed25519.NewKeyFromSeed(seed("b")).Public().(ed25519.PublicKey)
	const ts = int64(1_764_800_000)
	body := []byte(`{"k":"v"}`)
	sig := machinesign.Sign(priv, "POST", "/api/v1/x", body, ts, "m1", "")
	nowMs := func(d int64) int64 { return (ts+d)*1000 + 0 }
	addN := func(name string, key ed25519.PublicKey, now int64, method, path string, body []byte, ts int64, mid, nonce, sig string) {
		f.Verify = append(f.Verify, verifyVec{
			Name: name, PublicHex: hex.EncodeToString(key), NowMs: now, Method: method, PathB64: b64([]byte(path)),
			BodyB64: b64(body), Timestamp: ts, MachineID: mid, Nonce: nonce, Signature: sig,
			Want: machinesign.Verify(key, time.UnixMilli(now), method, path, body, ts, mid, nonce, sig, nil),
		})
	}
	add := func(name string, key ed25519.PublicKey, now int64, method, path string, body []byte, ts int64, mid, sig string) {
		addN(name, key, now, method, path, body, ts, mid, "", sig)
	}
	add("valid", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window edge past", pub, nowMs(300), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window edge future", pub, nowMs(-300), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window +300.999s", pub, nowMs(300)+999, "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window past 301", pub, nowMs(301), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window future 301", pub, nowMs(-301), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("window -300.001s", pub, nowMs(-300)-1, "POST", "/api/v1/x", body, ts, "m1", sig)
	add("upper-case hex", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", strings.ToUpper(sig))
	add("spaces around", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", " \t"+sig+"\r\n")
	add("nbsp and nel around", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", "\u00a0"+sig+"\u0085")
	add("bom before", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", "\ufeff"+sig)
	add("odd hex", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", sig[:len(sig)-1])
	add("short", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", sig[:len(sig)-2])
	add("long", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", sig+"00")
	add("not hex", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", "zz"+sig[2:])
	add("empty", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", "")
	add("wrong key", other, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", sig)
	add("wrong method", pub, nowMs(0), "GET", "/api/v1/x", body, ts, "m1", sig)
	add("lower-case method", pub, nowMs(0), "post", "/api/v1/x", body, ts, "m1", sig)
	add("wrong path", pub, nowMs(0), "POST", "/api/v1/y", body, ts, "m1", sig)
	add("query not covered", pub, nowMs(0), "POST", "/api/v1/x?q=1", body, ts, "m1", sig)
	add("wrong body", pub, nowMs(0), "POST", "/api/v1/x", []byte(`{"k":"w"}`), ts, "m1", sig)
	add("no body", pub, nowMs(0), "POST", "/api/v1/x", nil, ts, "m1", sig)
	add("wrong timestamp", pub, nowMs(0), "POST", "/api/v1/x", body, ts+1, "m1", sig)
	add("wrong machine", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m2", sig)
	bitflip := []byte(sig)
	if bitflip[10] == '0' {
		bitflip[10] = '1'
	} else {
		bitflip[10] = '0'
	}
	add("bit flipped", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", string(bitflip))
	const nonce = "0123456789abcdef0123456789abcdef"
	nsig := machinesign.Sign(priv, "POST", "/api/v1/x", body, ts, "m1", nonce)
	addN("nonce valid", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", nonce, nsig)
	addN("nonce other", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", "fedcba9876543210fedcba9876543210", nsig)
	add("nonce signature without its nonce", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", nsig)
	addN("five-line signature with a nonce", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", nonce, sig)
	upper := strings.ToUpper(nonce)
	addN("nonce upper-case", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", upper,
		machinesign.Sign(priv, "POST", "/api/v1/x", body, ts, "m1", upper))
	addN("nonce short", pub, nowMs(0), "POST", "/api/v1/x", body, ts, "m1", nonce[:31],
		machinesign.Sign(priv, "POST", "/api/v1/x", body, ts, "m1", nonce[:31]))
	addN("nonce window past 301", pub, nowMs(301), "POST", "/api/v1/x", body, ts, "m1", nonce, nsig)

	for _, c := range []struct{ now, ts int64 }{
		{1_000_000, 1_000}, {1_000_000, 700}, {1_000_000, 699}, {1_000_000, 1_300}, {1_000_000, 1_301},
		{1_000_999, 1_300}, {1_301_000, 1_000}, {1_300_999, 1_000}, {-1, -301}, {-1, -302}, {-1, 299}, {-1, 300},
		{0, -300}, {0, 300}, {0, 301}, {0, -9_223_372_036_854_775_808}, {9_223_372_036_854_775, 9_223_372_036_854_775_807},
	} {
		f.Window = append(f.Window, tsVec{NowMs: c.now, Timestamp: c.ts, Want: machinesign.VerifyTimestamp(time.UnixMilli(c.now), c.ts)})
	}

	// Replay: the plan-pinned cache (512 per bucket, 600 s TTL).
	cache := machinesign.NewReplayCache()
	const t0 = int64(1_764_800_000_000)
	check := func(at int64, bucket, sig string) {
		f.Replay = append(f.Replay, replayStep{AtMs: at, Bucket: bucket, Signature: sig,
			Want: int(cache.Check(time.UnixMilli(at), bucket, sig))})
	}
	for i := 0; i < machinesign.ReplayQuota; i++ {
		check(t0+int64(i), "m1|heartbeat", fmt.Sprintf("s%03d", i))
	}
	check(t0+600, "m1|heartbeat", "over")
	check(t0+601, "m1|heartbeat", "s000")
	check(t0+602, "m2|heartbeat", "s000")
	check(t0+603, "m1|inbox", "s000")
	check(t0+600_000, "m1|heartbeat", "after-ttl-exact")
	check(t0+600_001, "m1|heartbeat", "after-ttl-1ms")
	check(t0+600_002, "m1|heartbeat", "s000")
	check(t0+600_003, "m1|heartbeat", "s001")
	check(t0+600_511, "m1|heartbeat", "s511")
	check(t0+600_512, "m1|heartbeat", "s510")
	check(t0+1_200_000, "m2|heartbeat", "late")
	check(t0+1_200_001, "m2|heartbeat", "s000")
	check(t0+1_200_002, "m1|heartbeat", "after-ttl-1ms")
	check(t0+1_200_602, "m1|heartbeat", "s000")
	check(t0-5_000, "m3|heartbeat", "past")
	check(t0-5_000, "m3|heartbeat", "past")

	for _, c := range [][3]string{{"POST", "/api/v1/x", "m1"}, {"GET", "/a b", ""}, {"", "", "é"}} {
		f.Describe = append(f.Describe, describeVec{Method: c[0], Path: c[1], MachineID: c[2], Want: machinesign.Describe(c[0], c[1], c[2])})
	}

	want, err := json.MarshalIndent(f, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')
	if os.Getenv("PF_WRITE_B3_VECTORS") == "1" {
		if err := os.WriteFile(vecPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, regen)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("conformance/tables/machinesign-vectors.json is stale: run %s", regen)
	}
}

// The TS side: every request the TS port signed must carry Go's canonical
// string and verify under Go's machinesign; Ed25519 is deterministic, so
// Go's own signature over the same request is the same bytes.
type tsSigned struct {
	SeedHex      string `json:"seed_hex"`
	PublicHex    string `json:"public_hex"`
	Method       string `json:"method"`
	PathB64      string `json:"path_b64"`
	BodyB64      string `json:"body_b64"`
	Timestamp    string `json:"timestamp"`
	MachineID    string `json:"machine_id"`
	Nonce        string `json:"nonce"`
	CanonicalB64 string `json:"canonical_b64"`
	Signature    string `json:"signature"`
}

type tsFile struct {
	Comment string     `json:"comment"`
	Signed  []tsSigned `json:"signed"`
}

func TestTSSignedVectorsVerifyInGo(t *testing.T) {
	raw, err := os.ReadFile(tsVecPath)
	if err != nil {
		t.Fatalf("%v (write it: node packages/pf-core/scripts/gen-b3-vectors.ts)", err)
	}
	var f tsFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Signed) < 50 {
		t.Fatalf("the TS vector file holds %d signed requests, want at least 50", len(f.Signed))
	}
	dec := func(s string) []byte {
		b, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for i, v := range f.Signed {
		seedB, err := hex.DecodeString(v.SeedHex)
		if err != nil || len(seedB) != ed25519.SeedSize {
			t.Fatalf("#%d: seed %q", i, v.SeedHex)
		}
		priv := ed25519.NewKeyFromSeed(seedB)
		pub := priv.Public().(ed25519.PublicKey)
		if hex.EncodeToString(pub) != v.PublicHex {
			t.Errorf("#%d: TS public key %s, Go derives %s", i, v.PublicHex, hex.EncodeToString(pub))
		}
		ts, err := strconv.ParseInt(v.Timestamp, 10, 64)
		if err != nil {
			t.Fatalf("#%d: timestamp %q", i, v.Timestamp)
		}
		path, body := string(dec(v.PathB64)), dec(v.BodyB64)
		if got := machinesign.Canonical(v.Method, path, body, ts, v.MachineID, v.Nonce); got != string(dec(v.CanonicalB64)) {
			t.Errorf("#%d: canonical differs:\n go %q\n ts %q", i, got, dec(v.CanonicalB64))
		}
		if !machinesign.Verify(pub, time.Unix(ts, 0), v.Method, path, body, ts, v.MachineID, v.Nonce, v.Signature, nil) {
			t.Errorf("#%d: Go refuses the TS signature %s", i, v.Signature)
		}
		if got := machinesign.Sign(priv, v.Method, path, body, ts, v.MachineID, v.Nonce); got != v.Signature {
			t.Errorf("#%d: Go signs %s, TS signed %s", i, got, v.Signature)
		}
	}
}
