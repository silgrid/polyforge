package server

// messaging_images_test.go: the images of a chat message. They come with
// the send (POST /api/v1/messages, the one messaging route that takes a
// large body), are read one by one by whoever reads their message (GET
// .../messages/{id}/images/{image}) and are deleted by their sender alone; a
// refused send leaves no conversation, no message and no file.

import (
	"bytes"
	"crypto/rand"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	pngHead  = "\x89PNG\r\n\x1a\n"
	jpegHead = "\xff\xd8\xff\xe0"
	gifHead  = "GIF89a"
	webpHead = "RIFF\x00\x00\x00\x00WEBPVP8 "
)

// testImage answers an image of size bytes that begins with head.
func testImage(t *testing.T, mime, head string, size int) api.SendMessageImage {
	t.Helper()
	data := make([]byte, size)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	copy(data, head)
	return api.SendMessageImage{Mime: mime, Data: data}
}

// imageFiles answers the names under the data directory's chat-images.
func imageFiles(t *testing.T, e *srvEnv) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(e.dataDir, "chat-images"))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var out []string
	for _, entry := range entries {
		out = append(out, entry.Name())
	}
	return out
}

func sendImages(t *testing.T, e *srvEnv, from groupPeer, req api.SendMessage) api.Message {
	t.Helper()
	var sent api.Message
	code, raw := e.do(t, "POST", "/api/v1/messages", from.key, req, &sent)
	if code != http.StatusOK || len(sent.Images) != len(req.Images) {
		t.Fatalf("send: %d %.300s", code, raw)
	}
	return sent
}

func imagePath(msg api.Message, i int) string {
	return "/api/v1/messages/" + msg.ID + "/images/" + msg.Images[i].ID
}

// refusal answers a request's status and its refusal's code and reason.
func refusal(t *testing.T, e *srvEnv, method, path, key string, body any) (int, string, string) {
	t.Helper()
	var got struct {
		Code  string `json:"code"`
		Extra struct {
			Reason string `json:"reason"`
		} `json:"extra"`
	}
	code, _ := e.do(t, method, path, key, body, &got)
	return code, got.Code, got.Extra.Reason
}

func TestMessageImageSendsAndReadsBackByteForByte(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "img-alice", "img-bob", "img-carol")
	alice, bob, carol := p[0], p[1], p[2]
	images := []api.SendMessageImage{
		testImage(t, "image/png", pngHead, api.MessageImageMaxBytes),
		testImage(t, "image/jpeg", jpegHead, api.MessageImageMaxBytes),
	}
	sent := sendImages(t, e, alice, api.SendMessage{To: bob.id, Text: "两张大图", Images: images})
	small := sendImages(t, e, alice, api.SendMessage{To: bob.id, Text: "小图", Images: []api.SendMessageImage{
		testImage(t, "image/webp", webpHead, 40), testImage(t, "image/gif", gifHead, 30),
		testImage(t, "image/png", pngHead, 20), testImage(t, "image/jpeg", jpegHead, 10)}})
	for i, img := range sent.Images {
		if img.ID == "" || img.Mime != images[i].Mime || img.Size != int64(len(images[i].Data)) || img.Deleted {
			t.Fatalf("image %d of the answer: %+v", i, img)
		}
		for _, reader := range []groupPeer{alice, bob, {e.adminID, e.key}} {
			req, _ := http.NewRequest("GET", e.ts.URL+imagePath(sent, i), nil)
			req.Header.Set("Authorization", "Bearer "+reader.key)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			got, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || resp.StatusCode != http.StatusOK || !bytes.Equal(got, images[i].Data) {
				t.Fatalf("%s reads image %d: %d, %d bytes, %v", reader.id, i, resp.StatusCode, len(got), err)
			}
			if resp.Header.Get("Content-Type") != images[i].Mime || resp.Header.Get("Content-Length") != strconv.Itoa(len(images[i].Data)) {
				t.Fatalf("image %d's headers: %v", i, resp.Header)
			}
		}
	}
	info, err := os.Stat(filepath.Join(e.dataDir, "chat-images"))
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("the directory: %v %v", info, err)
	}
	if info, err = os.Stat(filepath.Join(e.dataDir, "chat-images", sent.Images[0].ID)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the file: %v %v", info, err)
	}
	if got := imageFiles(t, e); len(got) != 6 {
		t.Fatalf("files after two sends: %v", got)
	}

	// Every read of the messages names their images, in order.
	plain := sendImages(t, e, bob, api.SendMessage{To: alice.id, Text: "看到了"})
	var page api.MessagePage
	code, raw := e.do(t, "GET", "/api/v1/conversations/"+sent.ConversationID+"/messages?before=99", bob.key, nil, &page)
	if code != http.StatusOK || !reflect.DeepEqual(page.Messages, []api.Message{sent, small, plain}) || strings.Count(string(raw), `"images"`) != 2 {
		t.Fatalf("the history: %d %s", code, raw)
	}
	var one api.Message
	if code, raw := e.do(t, "GET", "/api/v1/messages/"+small.ID, bob.key, nil, &one); code != http.StatusOK || !reflect.DeepEqual(one, small) {
		t.Fatalf("one message: %d %s", code, raw)
	}

	if code, got, _ := refusal(t, e, "GET", imagePath(sent, 0), carol.key, nil); code != http.StatusForbidden || got != api.ErrAuthForbidden {
		t.Fatalf("an outsider's read: %d %s", code, got)
	}
	if code, _, _ := refusal(t, e, "GET", imagePath(sent, 0), "", nil); code != http.StatusUnauthorized {
		t.Fatalf("a read without a key: %d", code)
	}
	// An image is found under its own message only.
	for _, path := range []string{"/api/v1/messages/" + small.ID + "/images/" + sent.Images[0].ID, "/api/v1/messages/" + sent.ID + "/images/img_none"} {
		if code, got, reason := refusal(t, e, "GET", path, bob.key, nil); code != http.StatusNotFound || got != api.ErrCoreNotFound || reason != "" {
			t.Fatalf("%s: %d %s %s", path, code, got, reason)
		}
	}
}

func TestMessageImageOfAGroupFollowsItsMembers(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "grp-alice", "grp-bob", "grp-carol", "grp-dave")
	alice, bob, carol, dave := p[0], p[1], p[2], p[3]
	var g api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key,
		api.CreateGroup{Name: "图", Members: []string{bob.id, carol.id}}, &g); code != http.StatusOK {
		t.Fatalf("create: %d %s", code, raw)
	}
	send := func() api.Message {
		return sendImages(t, e, alice, api.SendMessage{ConversationID: g.ID, Text: "[图片]",
			Images: []api.SendMessageImage{testImage(t, "image/png", pngHead, 100)}})
	}
	early := send()
	if code, raw := e.do(t, "GET", imagePath(early, 0), bob.key, nil, nil); code != http.StatusOK || !strings.HasPrefix(string(raw), pngHead) {
		t.Fatalf("a member's read: %d", code)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/conversations/"+g.ID+"/members/"+carol.id, alice.key, nil, nil); code != http.StatusOK {
		t.Fatalf("remove: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/conversations/"+g.ID+"/members", alice.key, api.AddMembers{Members: []string{dave.id}}, nil); code != http.StatusOK {
		t.Fatalf("add: %d %s", code, raw)
	}
	for _, c := range []struct {
		who, key, want string
	}{
		{"a removed member", carol.key, api.ErrAuthForbidden},
		{"an admin outside the group", e.key, api.ErrAuthForbidden},
		{"a member who joined later", dave.key, api.ErrCoreNotFound},
	} {
		if _, got, _ := refusal(t, e, "GET", imagePath(early, 0), c.key, nil); got != c.want {
			t.Errorf("%s reads with %q, want %s", c.who, got, c.want)
		}
	}
	if code, _ := e.do(t, "GET", imagePath(send(), 0), dave.key, nil, nil); code != http.StatusOK {
		t.Fatalf("an image after the joining: %d", code)
	}
}

func TestMessageImageRefusedSendLeavesNothing(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "ref-alice", "ref-bob")
	alice, bob := p[0], p[1]
	small := testImage(t, "image/png", pngHead, 100)
	nothing := func(t *testing.T, messages int) {
		t.Helper()
		var convs, msgs, images int
		if err := e.db.QueryRow(`SELECT (SELECT COUNT(*) FROM conversations), (SELECT COUNT(*) FROM messages), (SELECT COUNT(*) FROM message_images)`).
			Scan(&convs, &msgs, &images); err != nil {
			t.Fatal(err)
		}
		if convs != min(messages, 1) || msgs != messages || images != 0 || len(imageFiles(t, e)) != 0 {
			t.Fatalf("left behind: %d conversations, %d messages, %d images, files %v", convs, msgs, images, imageFiles(t, e))
		}
	}
	for _, c := range []struct {
		name, text   string
		images       []api.SendMessageImage
		code, reason string
	}{
		{"five images", "x", []api.SendMessageImage{small, small, small, small, small}, api.ErrCoreTooLarge, api.ReasonImageCount},
		{"an image over 2 MB", "x", []api.SendMessageImage{small, testImage(t, "image/png", pngHead, api.MessageImageMaxBytes+1)}, api.ErrCoreTooLarge, api.ReasonImageSize},
		{"over 4 MB together", "x", []api.SendMessageImage{testImage(t, "image/png", pngHead, api.MessageImageMaxBytes),
			testImage(t, "image/png", pngHead, api.MessageImageMaxBytes), small}, api.ErrCoreTooLarge, api.ReasonImageTotal},
		{"another format than declared", "x", []api.SendMessageImage{small, {Mime: "image/jpeg", Data: small.Data}}, api.ErrCoreBadInput, api.ReasonImageType},
		{"SVG", "x", []api.SendMessageImage{{Mime: "image/svg+xml", Data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)}}, api.ErrCoreBadInput, api.ReasonImageType},
		{"a format no message takes", "x", []api.SendMessageImage{{Mime: "image/bmp", Data: []byte("BM0000000000")}}, api.ErrCoreBadInput, api.ReasonImageType},
		{"no bytes", "x", []api.SendMessageImage{{Mime: "image/png"}}, api.ErrCoreBadInput, api.ReasonImageType},
		{"no text", " ", []api.SendMessageImage{small}, api.ErrCoreBadInput, ""},
		{"a secret in the text", "key pf_k1_ABCDEFGHIJKLMNOP", []api.SendMessageImage{small}, api.ErrCoreSecret, ""},
		{"a body over 8 MB", "x", []api.SendMessageImage{testImage(t, "image/png", pngHead, 7<<20)}, api.ErrCoreBadInput, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, code, reason := refusal(t, e, "POST", "/api/v1/messages", alice.key, api.SendMessage{To: bob.id, Text: c.text, Images: c.images})
			if code != c.code || reason != c.reason {
				t.Errorf("refused as %q %q, want %s %q", code, reason, c.code, c.reason)
			}
			nothing(t, 0)
		})
	}
	t.Run("another route's body stays at 1 MB", func(t *testing.T) {
		if code, got, _ := refusal(t, e, "POST", "/api/v1/conversations", alice.key,
			api.CreateGroup{Name: strings.Repeat("x", 1<<20), Members: []string{bob.id}}); code != http.StatusBadRequest || got != api.ErrCoreBadInput {
			t.Fatalf("a 1 MB group name: %d %s", code, got)
		}
	})
	t.Run("the flood cap", func(t *testing.T) {
		for i := 0; i < 60; i++ {
			sendImages(t, e, alice, api.SendMessage{To: bob.id, Text: "x"})
		}
		if _, code, _ := refusal(t, e, "POST", "/api/v1/messages", alice.key, api.SendMessage{To: bob.id, Text: "x",
			Images: []api.SendMessageImage{small}}); code != api.ErrCoreTooMany {
			t.Fatalf("past the cap: %s", code)
		}
		nothing(t, 60)
	})
	t.Run("a database that fails", func(t *testing.T) {
		if _, err := e.db.Exec(`CREATE TRIGGER no_images BEFORE INSERT ON message_images BEGIN SELECT RAISE(ABORT, 'no'); END`); err != nil {
			t.Fatal(err)
		}
		if _, code, _ := refusal(t, e, "POST", "/api/v1/messages", bob.key, api.SendMessage{To: alice.id, Text: "x",
			Images: []api.SendMessageImage{small, small}}); code != api.ErrCoreInternal {
			t.Fatalf("the failed insert answers %s", code)
		}
		nothing(t, 60)
	})
}

func TestMessageImageDeletedByItsSenderAlone(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "del-alice", "del-bob")
	alice, bob := p[0], p[1]
	image := testImage(t, "image/png", pngHead, 100)
	sent := sendImages(t, e, alice, api.SendMessage{To: bob.id, Text: "看图", Images: []api.SendMessageImage{image, image}})
	for who, key := range map[string]string{"the reader": bob.key, "an admin": e.key} {
		if code, got, _ := refusal(t, e, "DELETE", imagePath(sent, 0), key, nil); code != http.StatusForbidden || got != api.ErrAuthForbidden {
			t.Fatalf("%s deletes with %d %s", who, code, got)
		}
	}
	if code, got, _ := refusal(t, e, "DELETE", "/api/v1/messages/"+sent.ID+"/images/img_none", alice.key, nil); code != http.StatusNotFound || got != api.ErrCoreNotFound {
		t.Fatalf("an unknown image: %d %s", code, got)
	}
	file := filepath.Join(e.dataDir, "chat-images", sent.Images[0].ID)
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
	del := func() {
		t.Helper()
		if code, raw := e.do(t, "DELETE", imagePath(sent, 0), alice.key, nil, nil); code != http.StatusOK || strings.TrimSpace(string(raw)) != `{"ok":true}` {
			t.Fatalf("the sender's delete: %d %s", code, raw)
		}
		if got := imageFiles(t, e); !reflect.DeepEqual(got, []string{sent.Images[1].ID}) {
			t.Fatalf("files after the delete: %v", got)
		}
	}
	del()
	want := sent
	want.Images = []api.MessageImage{sent.Images[0], sent.Images[1]}
	want.Images[0].Deleted = true
	var got api.Message
	if code, raw := e.do(t, "GET", "/api/v1/messages/"+sent.ID, bob.key, nil, &got); code != http.StatusOK || !reflect.DeepEqual(got, want) {
		t.Fatalf("the message after the delete: %d %s", code, raw)
	}
	if code, got, reason := refusal(t, e, "GET", imagePath(sent, 0), bob.key, nil); code != http.StatusNotFound || got != api.ErrCoreNotFound || reason != api.ReasonImageDeleted {
		t.Fatalf("a read of the deleted image: %d %s %s", code, got, reason)
	}
	if code, _ := e.do(t, "GET", imagePath(sent, 1), bob.key, nil, nil); code != http.StatusOK {
		t.Fatalf("the other image: %d", code)
	}

	// A delete that stopped before the file went is finished by the next one.
	var first, second string
	if err := e.db.QueryRow(`SELECT deleted_at FROM message_images WHERE id=?1`, sent.Images[0].ID).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, image.Data, 0o600); err != nil {
		t.Fatal(err)
	}
	del()
	del()
	if err := e.db.QueryRow(`SELECT deleted_at FROM message_images WHERE id=?1`, sent.Images[0].ID).Scan(&second); err != nil || first != second {
		t.Fatalf("deleted again at %s, first at %s (%v)", second, first, err)
	}
}

func TestMessageImageFilesGoWithTheirGroup(t *testing.T) {
	e := newSrvEnv(t)
	p := groupPeers(t, e, "gone-alice", "gone-bob")
	alice, bob := p[0], p[1]
	image := testImage(t, "image/png", pngHead, 100)
	kept := sendImages(t, e, alice, api.SendMessage{To: bob.id, Text: "单聊", Images: []api.SendMessageImage{image}})
	var g api.Conversation
	if code, raw := e.do(t, "POST", "/api/v1/conversations", alice.key, api.CreateGroup{Name: "图", Members: []string{bob.id}}, &g); code != http.StatusOK {
		t.Fatalf("create: %d %s", code, raw)
	}
	for _, from := range []groupPeer{alice, bob} {
		sendImages(t, e, from, api.SendMessage{ConversationID: g.ID, Text: "群", Images: []api.SendMessageImage{image, image}})
	}
	if code, got, _ := refusal(t, e, "DELETE", "/api/v1/conversations/"+g.ID, bob.key, nil); code != http.StatusForbidden || got != api.ErrAuthForbidden || len(imageFiles(t, e)) != 5 {
		t.Fatalf("a refused delete: %d %s, files %v", code, got, imageFiles(t, e))
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/conversations/"+g.ID, alice.key, nil, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %s", code, raw)
	}
	var rows int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM message_images`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("image rows after the group: %d %v", rows, err)
	}
	if got := imageFiles(t, e); !reflect.DeepEqual(got, []string{kept.Images[0].ID}) {
		t.Fatalf("files after the group: %v", got)
	}
}
