package test

import (
	"strings"
	"testing"
)

func TestReleaseAdoptionContract(t *testing.T) {
	for step, markers := range map[string][]string{
		"release": {"artifacts/pre-release-tags.txt", "重入不覆盖", "多个版本、标签移动或意外的新版本都停", "已完整发布的版本直接采用", "未完成只允许由原规程续同一版本", "采用已有版本", "不为取证重复发布", "resumed"},
		"verify":  {"续发只允许发版前没有 V 或原有行完全未变", "所有旧标签及剥离行必须原样保留", "发布说明非空且对应 V", "无法核验不算成功", ".polyforge/release.sh --verify <V>", "要求退出 0"},
	} {
		text := w68Flat(t, "workflows/release/steps/"+step+".md")
		for _, marker := range markers {
			if !strings.Contains(text, marker) {
				t.Errorf("%s must state %q", step, marker)
			}
		}
	}
}
