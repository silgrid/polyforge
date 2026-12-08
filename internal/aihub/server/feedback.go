package server

// feedback.go: the feedback intake's HTTP face (wire: api/feedback.go).
// Off unless the server is started with --feedback-project: then
// EnableFeedback registers the routes; otherwise they answer the router's
// plain 404, as on an AIHub that predates them.
//
// Reach: the submit and status routes take no Bearer key — anyone who
// reaches the AIHub may call them, but only with a request signed by an
// install's feedback key. A step agent holds no such key (it lives in the
// station's data dir, never in a capsule), so it cannot submit. What
// bounds an anonymous caller: the signature, the in-memory rate limits
// below, the size bounds and the secret scan; nothing is stored for a
// refused report.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const laneFeedback replayLane = "feedback" // POST|GET /feedback (bucket per install id)

// maxFeedbackBody bounds the signed bytes read: the text bound, the
// screenshot's base64 and room for the JSON around them.
const maxFeedbackBody = core.MaxFeedbackTextBytes + (core.MaxFeedbackScreenshotBytes/3+1)*4 + 64<<10

// EnableFeedback opens the intake: reports are filed in project (it must
// exist). Call it before serving.
func (s *Server) EnableFeedback(project string) error {
	if err := s.Feedback.Enable(project); err != nil {
		return err
	}
	s.mux.HandleFunc("POST /api/v1/feedback", anon(s.hSubmitFeedback))
	s.mux.HandleFunc("GET /api/v1/feedback", anon(s.hListFeedback))
	s.mux.HandleFunc("GET /api/v1/feedback/{id}/screenshot", s.auth(s.hFeedbackScreenshot))
	return nil
}

// FeedbackInstallID derives an install's id from its public key, so a key
// names exactly one install and no registration step is needed.
func FeedbackInstallID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return "fbi_" + hex.EncodeToString(sum[:16])
}

// verifyInstall checks an install-signed request and answers the install
// id, its key and the body. The nonce is required: this face never had the
// machine face's older five-line form.
func (s *Server) verifyInstall(r *http.Request) (string, string, []byte, error) {
	keyB64 := strings.TrimSpace(r.Header.Get(api.HeaderInstallKey))
	tsRaw := strings.TrimSpace(r.Header.Get(machinesign.HeaderTimestamp))
	sig := strings.TrimSpace(r.Header.Get(machinesign.HeaderSignature))
	nonce := strings.TrimSpace(r.Header.Get(machinesign.HeaderNonce))
	if keyB64 == "" || tsRaw == "" || sig == "" || nonce == "" {
		return "", "", nil, core.Fail(api.ErrAuthUnauthorized, "",
			"an install-signed request required (%s, X-PF-Timestamp, X-PF-Nonce, X-PF-Signature)", api.HeaderInstallKey)
	}
	pub, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return "", "", nil, core.Fail(api.ErrAuthUnauthorized, "", "%s: not a base64 Ed25519 public key", api.HeaderInstallKey)
	}
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return "", "", nil, core.Fail(api.ErrAuthUnauthorized, "", "invalid X-PF-Timestamp")
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxFeedbackBody+1))
	if err != nil {
		return "", "", nil, core.Fail(api.ErrAuthUnauthorized, "", "unreadable request body")
	}
	if len(body) > maxFeedbackBody {
		return "", "", nil, core.Fail(api.ErrCoreTooLarge, "", "the report is over %d bytes", maxFeedbackBody)
	}
	id := FeedbackInstallID(pub)
	if !machinesign.Verify(ed25519.PublicKey(pub), time.Now(), r.Method, r.URL.Path, body, ts, id, nonce, sig, nil) {
		return "", "", nil, core.Fail(api.ErrAuthUnauthorized, "",
			"install signature is missing, invalid, or out of the ±%d s window", machinesign.Window)
	}
	if err := replayVerdict(s.replay.Check(time.Now(), replayBucket(id, laneFeedback), machinesign.ReplayKey(sig, nonce)),
		id, laneFeedback, "install signature replayed"); err != nil {
		return "", "", nil, err
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	return id, keyB64, body, nil
}

func (s *Server) hSubmitFeedback(w http.ResponseWriter, r *http.Request) error {
	installID, pub, body, err := s.verifyInstall(r)
	if err != nil {
		return err
	}
	ip := clientIP(r)
	if err := s.fbLimit.admit(time.Now(), installID, ip); err != nil {
		return err
	}
	var rep api.FeedbackSubmit
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rep); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	if err := core.CheckFeedback(&rep); err != nil {
		return err
	}
	in := core.FeedbackInput{InstallID: installID, PublicKey: pub, IPHash: ipHash(ip), Report: rep}
	if sh := rep.Screenshot; sh != nil {
		if sh.Type != "image/png" && sh.Type != "image/jpeg" {
			return core.Fail(api.ErrCoreBadInput, "", "screenshot.type %q: image/png or image/jpeg", sh.Type)
		}
		data, err := base64.StdEncoding.DecodeString(sh.Data)
		if err != nil || len(data) == 0 {
			return core.Fail(api.ErrCoreBadInput, "", "screenshot.data: not standard base64")
		}
		if len(data) > core.MaxFeedbackScreenshotBytes {
			return core.Fail(api.ErrCoreTooLarge, "", "the screenshot is %d bytes, over the %d-byte bound", len(data), core.MaxFeedbackScreenshotBytes)
		}
		in.Screenshot, in.ScreenshotType = data, sh.Type
	}
	acc, err := s.Feedback.Submit(in)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, acc)
}

func (s *Server) hListFeedback(w http.ResponseWriter, r *http.Request) error {
	installID, _, _, err := s.verifyInstall(r)
	if err != nil {
		return err
	}
	list, err := s.Feedback.List(installID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

// hFeedbackScreenshot serves a report's image to a key that reads its
// work item; anyone else gets the work item's concealed answer.
func (s *Server) hFeedbackScreenshot(w http.ResponseWriter, r *http.Request, idn *identity) error {
	wiID, mime, data, err := s.Feedback.Screenshot(r.PathValue("id"))
	if err != nil {
		return err
	}
	g, err := s.resolveWIGrant(idn, wiID)
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	if len(data) == 0 {
		return core.Fail(api.ErrCoreNotFound, "", "feedback %s carries no screenshot", r.PathValue("id"))
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return nil
}

// clientIP answers the caller's address. X-Forwarded-For is believed only
// from a loopback or private peer (the HTTPS front deploy.sh runs beside
// the AIHub), and then only its last entry, the one that front wrote; a
// public peer's header is the caller's own and is ignored.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer := net.ParseIP(host)
	if peer == nil || !(peer.IsLoopback() || peer.IsPrivate()) {
		return host
	}
	xff := r.Header.Values("X-Forwarded-For")
	if len(xff) == 0 {
		return host
	}
	parts := strings.Split(xff[len(xff)-1], ",")
	if ip := net.ParseIP(strings.TrimSpace(parts[len(parts)-1])); ip != nil {
		return ip.String()
	}
	return host
}

func ipHash(ip string) string {
	sum := sha256.Sum256([]byte(ip))
	return hex.EncodeToString(sum[:8])
}

// Rate limits of the intake. They live in memory: a restart forgets them,
// which reopens at most one day's quota.
type fbBound struct {
	what   string
	n      int
	window time.Duration
}

var (
	fbInstallBounds = []fbBound{{"install", 3, 10 * time.Minute}, {"install", 20, 24 * time.Hour}}
	fbIPBounds      = []fbBound{{"address", 50, 24 * time.Hour}}
	fbGlobalBounds  = []fbBound{{"AIHub", 1000, 24 * time.Hour}}
)

// fbLimiter keeps the accepted submissions of the last day per install,
// per address and in all. A submission counts once it passes the
// signature check, whatever its outcome, so a refused flood costs the
// caller's own quota too.
type fbLimiter struct {
	mu        sync.Mutex
	installs  map[string][]time.Time
	ips       map[string][]time.Time
	global    []time.Time
	lastSweep time.Time
}

func newFBLimiter() *fbLimiter {
	return &fbLimiter{installs: map[string][]time.Time{}, ips: map[string][]time.Time{}}
}

func (l *fbLimiter) admit(now time.Time, install, ip string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.lastSweep) > time.Minute {
		l.sweep(now)
	}
	for _, c := range []struct {
		stamps []time.Time
		bounds []fbBound
	}{{l.global, fbGlobalBounds}, {l.ips[ip], fbIPBounds}, {l.installs[install], fbInstallBounds}} {
		for _, b := range c.bounds {
			in, oldest := 0, now
			for _, t := range c.stamps {
				if now.Sub(t) < b.window {
					in++
					if t.Before(oldest) {
						oldest = t
					}
				}
			}
			if in >= b.n {
				retry := int(b.window.Seconds()-now.Sub(oldest).Seconds()) + 1
				return core.FailExtra(api.ErrCoreTooMany, "FEEDBACK_RATE_LIMIT", map[string]string{"retry_after": strconv.Itoa(retry)},
					"%d reports per %s per %s reached; retry in %d s", b.n, b.what, b.window, retry)
			}
		}
	}
	l.global = append(l.global, now)
	l.ips[ip] = append(l.ips[ip], now)
	l.installs[install] = append(l.installs[install], now)
	return nil
}

// sweep drops the stamps older than a day, and the keys left empty, so
// memory follows the last day's submissions.
func (l *fbLimiter) sweep(now time.Time) {
	keep := func(ts []time.Time) []time.Time {
		out := ts[:0]
		for _, t := range ts {
			if now.Sub(t) < 24*time.Hour {
				out = append(out, t)
			}
		}
		return out
	}
	l.global = keep(l.global)
	for _, m := range []map[string][]time.Time{l.installs, l.ips} {
		for k, ts := range m {
			if ts = keep(ts); len(ts) == 0 {
				delete(m, k)
			} else {
				m[k] = ts
			}
		}
	}
	l.lastSweep = now
}
