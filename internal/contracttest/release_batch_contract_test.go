package test

import (
	"io/fs"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestReleaseBatchContract(t *testing.T) {
	for file, wants := range map[string][]string{
		"LANE.md":          {"brief: steps/release.md hub: {verbs: [get, list]}", "pf run release-object", "`batch`", "整组 `main`", "new_red: false", "不能仅凭没有新增红发版", "共享 AIHub 必须先于 Bundle", "核验未过不部署"},
		"steps/release.md": {"明确的发版授权", "无或多于一个均停", "`--help` 声明 `--pins`", "artifacts/release-batch.json", "逐仓确认固定提交仍在远端默认分支历史", "工作树干净并停在对应提交", "--pins ../../artifacts/release-pins.json", "version、commit、default_branch、batch、pins、origin_head_at_release、notes、repo、pre_release_tags_file、resumed", "认领前阻塞交接 `ask`，认领后失败用 `fail`"},
		"steps/verify.md":  {"批次和整组固定提交", "C 等于发布仓的固定提交", "带注解标签核对剥离后的提交", "轻量标签核对本身", "必须都是 C", "artifacts/verified-version.json", "任一失败用 `fail`"},
	} {
		text := w68Flat(t, "workflows/release/"+file)
		for _, want := range wants {
			if !strings.Contains(text, want) {
				t.Errorf("%s must state %q", file, want)
			}
		}
	}
}

func TestReleaseFilesNameNoPrivateProcedureOrTarget(t *testing.T) {
	root := v1Root(t)
	banned := regexp.MustCompile(`(?i)docker|ghcr\.io|intranet|checksum|\b[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\b`)
	err := filepath.WalkDir(filepath.Join(root, "workflows/release"), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if hit := banned.FindString(w68Raw(t, rel)); hit != "" {
			t.Errorf("%s names a private deployment detail: %q", rel, hit)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
