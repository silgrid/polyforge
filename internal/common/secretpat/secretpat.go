// Package secretpat is the one secret-shape scanner; aihub runs it before a message is stored (CORE-422).
package secretpat

import "regexp"

type Pattern struct {
	Name string
	Re   *regexp.Regexp
}

// Patterns is in scan order.
var Patterns = []Pattern{
	{"polyforge_key", regexp.MustCompile(`pf_k1_[A-Za-z0-9]{16,}`)},
	{"polyforge_short_key", regexp.MustCompile(`\bkey_[A-Za-z0-9]{12}`)},
	{"pem_private_key", regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----`)},
	{"openai_key", regexp.MustCompile(`sk-[A-Za-z0-9]{20,}`)},
	{"anthropic_key", regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]{20,}`)},
	{"aws_access_key", regexp.MustCompile(`AKIA[0-9A-Z]{16}`)},
	{"github_token", regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{30,}`)},
	{"slack_token", regexp.MustCompile(`xox[baprs]-[A-Za-z0-9-]{10,}`)},
	{"google_api_key", regexp.MustCompile(`AIza[0-9A-Za-z_-]{35}`)},
	{"hex64", regexp.MustCompile(`\b[0-9a-fA-F]{64}\b`)},
}

// Scan answers the first matching pattern's name.
func Scan(text string) (string, bool) {
	for _, p := range Patterns {
		if p.Re.MatchString(text) {
			return p.Name, true
		}
	}
	return "", false
}

// masks are the shapes Mask replaces beside Patterns: a URL's userinfo, an
// assignment whose name says it holds a credential, and the --password flag.
// Over-masking costs only fidelity, under-masking leaks, so the values are greedy.
var masks = []struct {
	re   *regexp.Regexp
	repl string
}{
	{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)[^/\s@]+@`), "${1}***@"},
	{regexp.MustCompile(`(?i)\b([a-z0-9_]*(?:api_key|token|secret|password|passwd)=)\S+`), "${1}***"},
	{regexp.MustCompile(`(?i)(--password\s+)\S+`), "${1}***"},
}

// Mask answers text with every credential-shaped substring replaced.
func Mask(text string) string {
	for _, m := range masks {
		text = m.re.ReplaceAllString(text, m.repl)
	}
	for _, p := range Patterns {
		text = p.Re.ReplaceAllString(text, "[masked "+p.Name+"]")
	}
	return text
}
