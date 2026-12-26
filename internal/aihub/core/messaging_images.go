package core

// messaging_images.go: the images of people's messages. The bytes are files
// of the data directory, chat-images/<image id>, never rewritten once they
// are in place (`pf aihub snapshot` hard-links them); message_images names
// them. Who may see a message sees its images, and only its sender deletes
// one.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

// checkImages refuses the images of a send over a bound (CORE-413) or whose
// bytes are not the declared format or not one a message takes (CORE-400).
func checkImages(images []api.SendMessageImage) error {
	if len(images) > api.MessageImagesMax {
		return Fail(api.ErrCoreTooLarge, api.ReasonImageCount, "message has %d images; the bound is %d", len(images), api.MessageImagesMax)
	}
	total := 0
	for i, img := range images {
		if len(img.Data) > api.MessageImageMaxBytes {
			return Fail(api.ErrCoreTooLarge, api.ReasonImageSize, "image %d is %d bytes; the bound is %d", i+1, len(img.Data), api.MessageImageMaxBytes)
		}
		if !slices.Contains(api.MessageImageTypes, img.Mime) {
			return Fail(api.ErrCoreBadInput, api.ReasonImageType, "image %d is %q; a message takes %v", i+1, img.Mime, api.MessageImageTypes)
		}
		if got := http.DetectContentType(img.Data); got != img.Mime {
			return Fail(api.ErrCoreBadInput, api.ReasonImageType, "image %d is sent as %s but its bytes are %s", i+1, img.Mime, got)
		}
		total += len(img.Data)
	}
	if total > api.MessageImagesMaxBytes {
		return Fail(api.ErrCoreTooLarge, api.ReasonImageTotal, "the images are %d bytes together; the bound is %d", total, api.MessageImagesMaxBytes)
	}
	return nil
}

// imageFile answers an image's file; "" answers their directory.
func (m *AdminManager) imageFile(id string) string {
	return filepath.Join(m.DataDir, "chat-images", id)
}

// removeImage removes one image's file; one already gone is no error.
func (m *AdminManager) removeImage(id string) error {
	if err := os.Remove(m.imageFile(id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// dropImages removes files no row names any more; what stays is logged.
func (m *AdminManager) dropImages(ids []string) {
	for _, id := range ids {
		if err := m.removeImage(id); err != nil {
			log.Printf("aihub: the file of image %s stays: %v", id, err)
		}
	}
}

// storeImages writes a send's images, before the rows that name them, and
// answers those rows; on an error it leaves no file.
func (m *AdminManager) storeImages(images []api.SendMessageImage) ([]api.MessageImage, error) {
	if len(images) == 0 {
		return nil, nil
	}
	if m.DataDir == "" {
		return nil, Fail(api.ErrCoreInternal, "", "images: data dir not configured")
	}
	if err := os.MkdirAll(m.imageFile(""), 0o700); err != nil {
		return nil, err
	}
	var stored []api.MessageImage
	for _, img := range images {
		id, err := NewID("img_")
		if err == nil {
			stored = append(stored, api.MessageImage{ID: id, Mime: img.Mime, Size: int64(len(img.Data))})
			err = atomicfile.Write(m.imageFile(id), img.Data, 0o600)
		}
		if err != nil {
			m.dropImages(imageIDs(stored))
			return nil, err
		}
	}
	return stored, nil
}

func imageIDs(images []api.MessageImage) []string {
	var ids []string
	for _, img := range images {
		ids = append(ids, img.ID)
	}
	return ids
}

func insertImagesTx(tx *sql.Tx, messageID string, images []api.MessageImage) error {
	for i, img := range images {
		if _, err := tx.Exec(`INSERT INTO message_images(id, message_id, position, mime, size) VALUES (?1,?2,?3,?4,?5)`,
			img.ID, messageID, i, img.Mime, img.Size); err != nil {
			return err
		}
	}
	return nil
}

// addImages puts the images on the messages that carry some. The caller has
// closed its own rows: the store has one connection.
func (m *AdminManager) addImages(messages []api.Message) error {
	at := map[string]*api.Message{}
	ids := []string{}
	for i := range messages {
		at[messages[i].ID] = &messages[i]
		ids = append(ids, messages[i].ID)
	}
	list, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := m.db.Query(`SELECT message_id, id, mime, size, deleted_at IS NOT NULL FROM message_images
		WHERE message_id IN (SELECT value FROM json_each(?1)) ORDER BY message_id, position`, string(list))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var messageID string
		var img api.MessageImage
		if err := rows.Scan(&messageID, &img.ID, &img.Mime, &img.Size, &img.Deleted); err != nil {
			return err
		}
		at[messageID].Images = append(at[messageID].Images, img)
	}
	return rows.Err()
}

// messageImage answers one image of a message the caller may see (Get's
// refusals), and the message; an image the message has not is CORE-404.
func (m *AdminManager) messageImage(callerID, messageID, imageID string, isAdmin bool) (*api.Message, api.MessageImage, error) {
	msg, err := m.Get(callerID, messageID, isAdmin)
	if err != nil {
		return nil, api.MessageImage{}, err
	}
	for _, img := range msg.Images {
		if img.ID == imageID {
			return msg, img, nil
		}
	}
	return nil, api.MessageImage{}, Fail(api.ErrCoreNotFound, "", "message %s has no image %q", messageID, imageID)
}

// ReadImage answers one image of a message the caller may see and its bytes.
// One its sender deleted is CORE-404 with ReasonImageDeleted; one whose file
// is missing (a database restored without the data directory) plain CORE-404.
func (m *AdminManager) ReadImage(callerID, messageID, imageID string, isAdmin bool) (api.MessageImage, []byte, error) {
	_, img, err := m.messageImage(callerID, messageID, imageID, isAdmin)
	if err != nil {
		return img, nil, err
	}
	if img.Deleted {
		return img, nil, Fail(api.ErrCoreNotFound, api.ReasonImageDeleted, "image %s was deleted by its sender", imageID)
	}
	data, err := os.ReadFile(m.imageFile(img.ID))
	if errors.Is(err, fs.ErrNotExist) {
		return img, nil, Fail(api.ErrCoreNotFound, "", "the file of image %s is missing", imageID)
	}
	return img, data, err
}

// DeleteImage deletes one image for good; the message and its text stay.
// Only the message's sender, while it may see the message, deletes: anyone
// else, an admin included, is AUTH-403. The row is marked before the file
// goes, so a delete that stopped between them is finished by the next one.
func (m *AdminManager) DeleteImage(callerID, messageID, imageID string, isAdmin bool) error {
	msg, img, err := m.messageImage(callerID, messageID, imageID, isAdmin)
	if err != nil {
		return err
	}
	if msg.SenderID != callerID {
		return Fail(api.ErrAuthForbidden, "", "only the sender of message %s deletes its images", messageID)
	}
	if _, err := m.db.Exec(`UPDATE message_images SET deleted_at=?2 WHERE id=?1 AND deleted_at IS NULL`, img.ID, Now()); err != nil {
		return err
	}
	return m.removeImage(img.ID)
}

// conversationImagesTx answers the ids of every image of a conversation.
func conversationImagesTx(tx *sql.Tx, convID string) ([]string, error) {
	rows, err := tx.Query(`SELECT i.id FROM message_images i JOIN messages msg ON msg.id=i.message_id WHERE msg.conversation_id=?1`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
