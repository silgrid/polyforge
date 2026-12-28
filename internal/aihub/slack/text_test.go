package slack

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSlackTextOut(t *testing.T) {
	if got := Bold("a<b>&c"); got != "*a&lt;b&gt;&amp;c*" {
		t.Fatalf("bold %q", got)
	}
	if got := Quote("一 <!channel>\n二 & 三"); got != ">一 &lt;!channel&gt;\n>二 &amp; 三" {
		t.Fatalf("quote %q", got)
	}
	for _, text := range []string{strings.Repeat("字", 4000), strings.Repeat("&", 4000), strings.Repeat("\n", 4000)} {
		got := Quote(text)
		body, cut := strings.CutSuffix(got, "\n全文在 Polyforge")
		if n := utf8.RuneCountInString(body); !cut || n > 2800 || n < 2795 {
			t.Fatalf("a long quote keeps %d characters, note %v", n, cut)
		}
		if strings.Count(body, "&") != strings.Count(body, "&amp;") {
			t.Fatalf("an escape is cut in half: …%q", body[len(body)-8:])
		}
	}
	if got := Quote(strings.Repeat("字", 2799)); utf8.RuneCountInString(got) != 2800 || strings.Contains(got, "全文") {
		t.Fatal("2800 characters were cut")
	}
}

func TestSlackTextIn(t *testing.T) {
	section := func(elements string) string {
		return `{"type":"rich_text_section","elements":[` + elements + `]}`
	}
	rich := func(parts ...string) string {
		return `[{"type":"rich_text","elements":[` + strings.Join(parts, ",") + `]}]`
	}
	for _, c := range []struct{ name, blocks, text, want string }{
		{"emoji", rich(section(`{"type":"text","text":"好 "},{"type":"emoji","name":"thumbsup","unicode":"1f44d-1f3fb"},{"type":"emoji","name":"party_us"}`)),
			"好 :thumbsup::party_us:", "好 👍🏻:party_us:"},
		{"address", rich(section(`{"type":"link","url":"https://a.test/x?a=1&b=2"},{"type":"text","text":" 和 "},{"type":"link","url":"http://b.test","text":"b.test"},{"type":"text","text":"，"},{"type":"link","url":"https://c.test","text":"这页"}`)),
			"", "https://a.test/x?a=1&b=2 和 b.test，这页 https://c.test"},
		{"address named by its end", rich(section(`{"type":"link","url":"https://a.test/team/deploy","text":"deploy"},{"type":"text","text":" "},{"type":"link","url":"mailto:a@b.test","text":"a@b.test"},{"type":"text","text":" "},{"type":"link","url":"https://a.test","text":"https://a.test"}`)),
			"", "deploy https://a.test/team/deploy a@b.test https://a.test"},
		{"bold and &", rich(section(`{"type":"text","text":"a & b < c","style":{"bold":true}}`)), "*a &amp; b &lt; c*", "a & b < c"},
		{"list", rich(section(`{"type":"text","text":"要做：\n"}`),
			`{"type":"rich_text_list","style":"bullet","indent":0,"elements":[`+section(`{"type":"text","text":"一"}`)+`,`+section(`{"type":"text","text":"二"}`)+`]}`,
			`{"type":"rich_text_list","style":"ordered","indent":1,"offset":1,"elements":[`+section(`{"type":"text","text":"三"}`)+`]}`,
			section(`{"type":"text","text":"完"}`)), "", "要做：\n- 一\n- 二\n  2. 三\n完"},
		{"quote and code", rich(`{"type":"rich_text_quote","elements":[{"type":"text","text":"x\ny"}]}`,
			`{"type":"rich_text_preformatted","elements":[{"type":"text","text":"if a {\n}"}]}`), "", "> x\n> y\n```\nif a {\n}\n```"},
		{"a mention", rich(section(`{"type":"user","user_id":"U2"},{"type":"text","text":" 看 a & b"}`)),
			"<@U2> 看 a &amp; b &lt;&gt; &amp;lt;", "<@U2> 看 a & b <> &lt;"},
		{"another block", `[{"type":"section","text":{"type":"mrkdwn","text":"x"}}]`, "x &amp; y", "x & y"},
		{"no blocks", `null`, "x &gt; y", "x > y"},
	} {
		if got := typedText(json.RawMessage(c.blocks), c.text); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	if got := typedText(nil, "no blocks at all"); got != "no blocks at all" {
		t.Errorf("no field: %q", got)
	}
}
