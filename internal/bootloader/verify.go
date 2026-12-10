package bootloader

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"
)

// payload is what stage 0 reads of a signed Bundle payload.
type payload struct {
	version    string
	components []payloadComponent
}

type payloadComponent struct {
	name, tree, sha256 string
	size, expanded     int64
	sizesValid         bool
}

var publishedPattern = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$`)

func strictBase64(raw json.RawMessage) ([]byte, bool) {
	s, ok := asString(raw)
	if !ok {
		return nil, false
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || base64.StdEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

// checkEnvelope is steps 4–5b of §I1.7 on an envelope (a .release.json's or the
// channel manifest's). installed: the payload's channel may be any the key signs.
func checkEnvelope(raw json.RawMessage, version string, installed bool) (*payload, error) {
	signatureInvalid := failure("release-signature-invalid")
	manifestInvalid := failure("release-manifest-invalid")
	var compact bytes.Buffer
	if json.Compact(&compact, raw) != nil || compact.Len() > 64<<10 {
		return nil, signatureInvalid
	}
	envelope, ok := asObject(raw)
	key, _ := envelope.str("key")
	if !ok || !envelope.keysAre("key", "payload", "signature") || key != img.keyID {
		return nil, signatureInvalid
	}
	body, ok1 := strictBase64(envelope["payload"])
	signature, ok2 := strictBase64(envelope["signature"])
	if !ok1 || !ok2 || len(signature) != ed25519.SignatureSize || !ed25519.Verify(img.key, body, signature) {
		return nil, signatureInvalid
	}
	p, ok := parseObject(body)
	if !ok {
		return nil, manifestInvalid
	}
	schema, okSchema := p.safeInt("schema")
	kind, _ := p.str("kind")
	channel, _ := p.str("channel")
	v, okVersion := p.str("version")
	published, okPublished := p.str("published")
	platform, _ := p.str("platform")
	requires, okRequires := asObject(p["requires"])
	base, okBase := requires.safeInt("base")
	allowed := []string{img.channel}
	if installed {
		allowed = append(slices.Clone(channels), img.channel)
	}
	list, okList := asArray(p["components"])
	if !okSchema || schema < 2 || kind != "bundle" || !slices.Contains(allowed, channel) || !okVersion ||
		!strictVersion.MatchString(v) || !okPublished || !validPublished(published) || platform != img.platform ||
		(version != "" && v != version) || !okRequires || !okBase || base < 1 || !okList || len(list) != len(components) {
		return nil, manifestInvalid
	}
	out := &payload{version: v}
	names := []string{}
	for _, item := range list {
		c, ok := asObject(item)
		name, _ := c.str("name")
		tree, _ := c.str("tree")
		if !ok || !hex64.MatchString(tree) {
			return nil, manifestInvalid
		}
		sha, _ := c.str("sha256")
		size, okSize := c.safeInt("size")
		expanded, okExpanded := c.safeInt("expanded")
		names = append(names, name)
		out.components = append(out.components, payloadComponent{name: name, tree: tree, sha256: sha, size: size,
			expanded: expanded, sizesValid: hex64.MatchString(sha) && okSize && size > 0 && okExpanded && expanded >= 0})
	}
	want := []string{}
	for _, c := range components {
		want = append(want, c.name)
	}
	if sortedJoin(names) != sortedJoin(want) {
		return nil, manifestInvalid
	}
	if base > img.level {
		return nil, failure("base-too-old")
	}
	return out, nil
}

// validPublished: a UTC second that exists (Date.parse and its toISOString agree).
func validPublished(s string) bool {
	if !publishedPattern.MatchString(s) {
		return false
	}
	t, err := time.Parse("2006-01-02T15:04:05Z", s)
	return err == nil && t.UTC().Format("2006-01-02T15:04:05Z") == s
}

// verifyRelease is V(R) on dir (§I1.7): full adds the layout and the tree digests
// (step 6). Answers the payload and the signed trees.
func verifyRelease(dir, version string, full bool) (*payload, map[string]string, error) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return nil, nil, failure("release-missing")
	}
	file := filepath.Join(dir, ".release.json")
	info, err = os.Lstat(file)
	if os.IsNotExist(err) {
		return nil, nil, failure("release-unsigned")
	}
	manifestInvalid := failure("release-manifest-invalid")
	if err != nil || !info.Mode().IsRegular() || info.Size() > 80<<10 {
		return nil, nil, manifestInvalid
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, nil, manifestInvalid
	}
	doc, ok := parseObject(b)
	schema, okSchema := doc.safeInt("schema")
	if !ok || !doc.keysAre("schema", "envelope") || !okSchema || schema != 1 {
		return nil, nil, manifestInvalid
	}
	p, err := checkEnvelope(doc["envelope"], version, true)
	if err != nil {
		return nil, nil, err
	}
	signed := map[string]string{}
	for _, c := range p.components {
		signed[c.name] = c.tree
	}
	if full {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != len(components)+1 {
			return nil, nil, errLayout
		}
		trees, err := releaseTrees(dir)
		if err != nil {
			return nil, nil, err
		}
		for _, c := range components {
			if trees[c.name] != signed[c.name] {
				return nil, nil, failure("release-tree-mismatch")
			}
		}
	}
	for _, name := range launcherFiles {
		if info, err := os.Lstat(filepath.Join(launcherOf(dir), name)); err != nil || !info.Mode().IsRegular() {
			return nil, nil, errLayout
		}
	}
	if info, err := os.Lstat(nodeOf(dir)); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o100 == 0 {
		return nil, nil, errLayout
	}
	return p, signed, nil
}
