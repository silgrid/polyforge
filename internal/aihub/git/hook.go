package git

// refs/pf-task/<repo> mirrors a task repo's own history: it may hold submodules and be rewritten, so the gitlink and
// non-fast-forward rules do not apply.

import (
	_ "embed"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

//go:embed pre-receive.tmpl
var preReceiveTemplate string

func hookTemplate(defaultMaxBlob, defaultMaxTaskBlob int64) string {
	return strings.NewReplacer(
		"{{MAXBLOB}}", strconv.FormatInt(defaultMaxBlob, 10),
		"{{MAXTASKBLOB}}", strconv.FormatInt(defaultMaxTaskBlob, 10),
	).Replace(preReceiveTemplate)
}

func writeHook(path string, maxBlob, maxTaskBlob int64) error {
	body := hookTemplate(maxBlob, maxTaskBlob)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	return atomicfile.Write(path, []byte(body), 0o755)
}
