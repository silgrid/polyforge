package bootloader

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// image is the image's own description (§I1.1, §I6.2): base.json and channel.json
// beside this executable.
type image struct {
	channel, root, keyID string
	key                  ed25519.PublicKey
	level                int64
	platform, version    string
	arch                 string
	origins              []string
}

var img *image

var (
	rootPattern  = regexp.MustCompile(`^/(?:[a-z0-9_-]+/)*[a-z0-9_-]+$`)
	keyIDPattern = regexp.MustCompile(`^([a-z][a-z0-9]{0,15})-[0-9a-f]{16}$`)
)

// keyIDFor is channel/envelope.mjs keyIdFor: the name and the first 16 hex digits
// of the SPKI DER's sha256.
func keyIDFor(key ed25519.PublicKey, name string) string {
	der, err := x509.MarshalPKIXPublicKey(key)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(der)
	return name + "-" + hex.EncodeToString(sum[:])[:16]
}

func parsePublicKey(text string) (ed25519.PublicKey, bool) {
	block, _ := pem.Decode([]byte(text))
	if block == nil || block.Type != "PUBLIC KEY" {
		return nil, false
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, false
	}
	ed, ok := key.(ed25519.PublicKey)
	return ed, ok
}

// pureOrigin is `new URL(o).origin === o` for an http(s) origin.
func pureOrigin(o string) bool {
	u, err := url.Parse(o)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	return u.Scheme+"://"+u.Host == o && u.Host == strings.ToLower(u.Host) && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == "" &&
		!(u.Scheme == "http" && u.Port() == "80") && !(u.Scheme == "https" && u.Port() == "443")
}

func archName() string {
	switch runtime.GOARCH {
	case "amd64", "arm64":
		return runtime.GOARCH
	}
	return ""
}

// loadImage checks base.json and channel.json; anything wrong is image-invalid
// (exit 4) for every subcommand.
func loadImage() *image {
	invalid := func() *image { raise("image-invalid", 4); return nil }
	baseBytes, err := os.ReadFile(filepath.Join(bootstrap, "base.json"))
	if err != nil {
		return invalid()
	}
	channelBytes, err := os.ReadFile(filepath.Join(bootstrap, "channel.json"))
	if err != nil {
		return invalid()
	}
	arch := archName()
	base, ok1 := parseObject(baseBytes)
	channel, ok2 := parseObject(channelBytes)
	if arch == "" || !ok1 || !ok2 {
		return invalid()
	}
	level, okLevel := base.safeInt("level")
	stage0, okStage0 := base.safeInt("stage0")
	platform, _ := base.str("platform")
	version, _ := base.str("version")
	if !okLevel || level != Level || !okStage0 || stage0 != Stage0 || platform != "linux/"+arch || versionParts(version) == nil ||
		!channel.keysAre("channel", "origins", "root", "keyId", "publicKeyPem") {
		return invalid()
	}
	name, _ := channel.str("channel")
	root, _ := channel.str("root")
	keyID, _ := channel.str("keyId")
	pemText, _ := channel.str("publicKeyPem")
	list, okList := asArray(channel["origins"])
	if !wordPattern.MatchString(name) || !okList || len(list) < 1 || len(list) > 8 || !rootPattern.MatchString(root) {
		return invalid()
	}
	origins := []string{}
	seen := map[string]bool{}
	for _, raw := range list {
		o, ok := asString(raw)
		if !ok || seen[o] || !pureOrigin(o) {
			return invalid()
		}
		seen[o] = true
		origins = append(origins, o)
	}
	m := keyIDPattern.FindStringSubmatch(keyID)
	key, okKey := parsePublicKey(pemText)
	if m == nil || !okKey || keyIDFor(key, m[1]) != keyID {
		return invalid()
	}
	return &image{channel: name, root: root, keyID: keyID, key: key, level: level, platform: platform,
		version: version, arch: arch, origins: origins}
}
