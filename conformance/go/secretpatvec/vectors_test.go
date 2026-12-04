package secretpatvec

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/secretpat"
)

var vecPath = filepath.Join("..", "..", "tables", "secretpat-vectors.json")

const regen = "PF_WRITE_B3_VECTORS=1 go test ./conformance/go/secretpatvec (from the repository root)"

type vector struct {
	In   string `json:"in"`
	Hit  bool   `json:"hit"`
	Name string `json:"name"`
	Mask string `json:"mask"`
}

type file struct {
	Comment  string   `json:"comment"`
	Patterns []string `json:"patterns"`
	Vectors  []vector `json:"vectors"`
}

func corpus() []string {
	gh := "ghp_" + strings.Repeat("Zz9", 12)
	hex64 := strings.Repeat("ab12", 16)
	return []string{
		// the package's own test corpus
		"key pf_k1_ABCDEFGHIJKLMNOP",
		strings.Repeat("a", 64),
		"-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
		"sk-abcdefghijklmnopqrstuvwxyz",
		"key key_ABCDEFGHIJKL",
		"w11 clean", "short deadbeef", "-----BEGIN PUBLIC KEY-----", "please review the plan",
		"monkey_business123 is ordinary prose",
		"push " + gh + " via https://deploy:pa55-word@proxy.example:3128/x and git://tok@h/r\n" +
			"DEPLOY_API_KEY=k-123 GITHUB_TOKEN=t-456 db_password=p-789 --password  hunter-9 ok",
		"ok 12 tests passed in 3.2s (see https://example.com/run/7)",
		// each pattern at and around its bounds
		"pf_k1_ABCDEFGHIJKLMNO", "pf_k1_ABCDEFGHIJKLMNOP", "xpf_k1_ABCDEFGHIJKLMNOPQRS-",
		"key_ABCDEFGHIJK", "key_ABCDEFGHIJKL", "monkey_ABCDEFGHIJKL", "_key_ABCDEFGHIJKL", "-key_ABCDEFGHIJKL",
		"ékey_ABCDEFGHIJKL", "key_ABCDEFGHIJKLMNOP",
		"-----BEGIN PRIVATE KEY-----", "-----BEGIN EC PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----",
		"-----BEGIN encrypted PRIVATE KEY-----",
		"sk-abcdefghijklmnopqrs", "sk-abcdefghijklmnopqrst", "sk-ant-api03-abcdefghij_KLMNOPQRST-uv",
		"sk-ant-abcdefghijklmnopqrs", "AKIAABCDEFGHIJKLMNOP", "AKIAabcdefghijklmnop", "AKIAABCDEFGHIJKLMNO",
		"gho_" + strings.Repeat("a", 30), "ghx_" + strings.Repeat("a", 30), "ghu_" + strings.Repeat("a", 29),
		"xoxb-1234567890", "xoxp-12345-6789", "xoxz-1234567890", "xoxa-123456789",
		"AIza" + strings.Repeat("B", 35), "AIza" + strings.Repeat("_", 34),
		hex64, hex64 + "a", "x" + hex64, "_" + hex64, "-" + hex64 + "-", "é" + hex64 + "é", strings.ToUpper(hex64),
		"g" + hex64[1:], hex64 + " " + hex64,
		// the masks
		"https://user:pass@host/p", "HTTPS://USER:PASS@HOST/P", "s3+ssh://k@h", "1http://u@h", "x-http://u@h",
		"http://@h", "http://u@", "http://a/b@h", "http://a b@h", "ftp://a\tb@h", "ftp://a\vb@h",
		"éhttp://u:p@h", "ſhttp://u:p@h", "http\u212A://u@h", "ſcheme://u@h", "\u212Aey://u@h",
		"API_KEY=abc", "api_key=abc", "my_token=t", "TOKEN=", "TOKEN= x", "x.SECRET=s", "PASSWD=p q",
		"pass=word", "ſecret=abc", "xſecret=abc", "token\u212A=abc", "to\u212Aen=abc", "toKen=abc",
		"PASSWORD=a\u00a0b c", "PASSWORD=a\u2028b", "PASSWORD=a\u0085b", "PASSWORD=a\vb", "PASSWORD=a\fb",
		"ab-token=1", "€token=1", "a_token=1 b_secret=2",
		"--password hunter2", "--PASSWORD\thunter2", "--password\nhunter2", "--password\vhunter2",
		"--password\u00a0hunter2", "--pasſword hunter2", "--password=hunter2", "--password", "--password  ",
		"x--password y", "---password z",
		// mixed and overlapping
		"sk-ant-abcdefghijklmnopqrstuvwxyz", "url https://pf_k1_ABCDEFGHIJKLMNOP@h", "API_KEY=" + hex64,
		"token=sk-abcdefghijklmnopqrstuvwxyz", "--password " + gh, "\u00e9t\u00e9 sans secret", "",
		"multi\nline https://a:b@c\nAPI_KEY=1\n--password p\n" + hex64,
		"emoji 😀 key_ABCDEFGHIJKL 😀", "😀" + hex64,
	}
}

func TestSecretpatVectorsAreCurrent(t *testing.T) {
	f := file{
		Comment: "internal/common/secretpat Scan and Mask over a fixed corpus; " + regen,
	}
	for _, p := range secretpat.Patterns {
		f.Patterns = append(f.Patterns, p.Name+" "+p.Re.String())
	}
	for _, in := range corpus() {
		name, hit := secretpat.Scan(in)
		f.Vectors = append(f.Vectors, vector{In: in, Hit: hit, Name: name, Mask: secretpat.Mask(in)})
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
		t.Fatalf("conformance/tables/secretpat-vectors.json is stale: run %s", regen)
	}
}
