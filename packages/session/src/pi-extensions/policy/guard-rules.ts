import * as path from "node:path";
// --- lexer ---------------------------------------------------------------
//
// Tokens: control operators, words (raw text kept — a `sleep 1m` trigger
// and a `trap 'kill …'` argument are read from it), and the positions a
// new command can start at.

interface Token {
	kind: "op" | "word";
	text: string; // the raw text (`'`"$n'` keeps its quotes)
	op: string; // the operator, ops only
	cmdPos: boolean; // a word may begin a command here
}

const OPS = ["&&", "||", ";;&", ";;", ";&", "|&", "|", ";", "&", "\n"];
const WRAPPERS = new Set(["command", "builtin", "exec", "env", "nice", "sudo", "timeout"]);
const RESUMERS = new Set(["do", "then", "else", "elif", "!", "time", "if", "while", "until"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isOpStart(c: string): boolean {
	return ";&|\n".includes(c);
}

function lex(input: string): Token[] {
	const toks: Token[] = [];
	let i = 0;
	// opensAtWord: the next word is at a command position (start of input,
	// after an op, after `(`/`{`/`$(`/backtick, or after a resumer word).
	let opensAtWord = true;
	const pushWord = (text: string) => {
		const bare = text.replace(/^['"]|['"]$/g, "");
		toks.push({ kind: "word", text, op: "", cmdPos: opensAtWord });
		// a resumer keyword (do/then/else/elif/!/time/if/while/until) keeps
		// the command position open for the word that follows it
		opensAtWord = RESUMERS.has(bare);
	};
	const pushOp = (op: string, opensNext = true) => {
		toks.push({ kind: "op", text: op, op, cmdPos: false });
		opensAtWord = opensNext;
	};
	while (i < input.length) {
		const c = input[i];
		if (c === " " || c === "\t" || c === "\r") {
			i++;
			continue;
		}
		if (c === "\\" && i + 1 < input.length) {
			i += 2; // escaped character: consumed, not interpreted
			continue;
		}
		if (c === "'") {
			const end = input.indexOf("'", i + 1);
			const stop = end === -1 ? input.length : end;
			pushWord(input.slice(i, stop + (end === -1 ? 0 : 1)));
			i = end === -1 ? input.length : end + 1;
			continue;
		}
		if (c === '"') {
			const end = input.indexOf('"', i + 1);
			const stop = end === -1 ? input.length : end;
			pushWord(input.slice(i, stop + (end === -1 ? 0 : 1)));
			i = end === -1 ? input.length : end + 1;
			continue;
		}
		if (c === "#") {
			// a comment runs to the end of the line; only from a word start
			if (!opensAtWord && toks.length > 0) {
				const prev = toks[toks.length - 1];
				if (prev.kind === "word" && !/[ \t]/.test(input[Math.max(0, i) - 1] ?? " ")) {
					// mid-word `#` (a#b): fall through to the word lexer
				} else {
					const nl = input.indexOf("\n", i);
					i = nl === -1 ? input.length : nl;
					continue;
				}
			} else {
				const nl = input.indexOf("\n", i);
				i = nl === -1 ? input.length : nl;
				continue;
			}
		}
		if (c === "$" && input.startsWith("$((", i)) {
			const close = input.indexOf("))", i + 3);
			i = close === -1 ? input.length : close + 2;
			pushWord("$((…))");
			continue;
		}
		if (c === "$" && input[i + 1] === "(") {
			pushOp("(", true); // $(…): scanned flat, like a group
			i += 2;
			continue;
		}
		if (c === "`") {
			pushOp("(", true); // backtick: scanned flat
			i += 1;
			continue;
		}
		if (c === "(" || c === "{") {
			pushOp(c, true);
			i += 1;
			continue;
		}
		if (c === ")" || c === "}") {
			pushOp(c, true); // a close can open the next command: `( … ) &`
			i += 1;
			continue;
		}
		if (isOpStart(c)) {
			if (c === "\n") {
				pushOp("\n");
				i += 1;
				continue;
			}
			// redirections swallow their `&` (>&, <&, N>&M) — a `>` or `<`
			// reached here as a word character instead
			if (c === "&") {
				if (input[i + 1] === "&") {
					pushOp("&&", true); // a command may follow &&
					i += 2;
					continue;
				}
				if (input[i + 1] === ">") {
					// &> or &>>: redirection, never a background marker
					i += input[i + 2] === ">" ? 3 : 2;
					pushWord("&>");
					continue;
				}
				pushOp("&", true); // the background marker: the next word starts a command (`a & wait`)
				i += 1;
				continue;
			}
			if (c === "|" && input[i + 1] === "&") {
				pushOp("|&", true); // a command may follow |&
				i += 2;
				continue;
			}
			if (c === "|" && input[i + 1] === "|") {
				pushOp("||", true); // a command may follow ||
				i += 2;
				continue;
			}
			const three = input.slice(i, i + 3);
			const two = input.slice(i, i + 2);
			if (three === ";;&") {
				pushOp(";;&");
				i += 3;
				continue;
			}
			if (two === ";;" || two === ";&") {
				pushOp(two);
				i += 2;
				continue;
			}
			pushOp(c === ";" ? ";" : "|", true);
			i += 1;
			continue;
		}
		if (c === "<" && input[i + 1] === "<") {
			// heredoc: skip the body to the delimiter line
			i += 2;
			if (input[i] === "-") i++;
			let delim = "";
			let quoted = false;
			if (input[i] === "'" || input[i] === '"') {
				quoted = true;
				const q = input[i];
				const end = input.indexOf(q, i + 1);
				delim = input.slice(i + 1, end === -1 ? input.length : end);
				i = end === -1 ? input.length : end + 1;
			} else {
				while (i < input.length && /[^\s;|&\n]/.test(input[i])) delim += input[i++];
			}
			// the rest of the line holds other tokens; the body follows the
			// next newline. Scan the line normally by remembering to skip
			// after its end.
			let lineEnd = input.indexOf("\n", i);
			if (lineEnd === -1) lineEnd = input.length;
			const bodyFrom = lineEnd + 1;
			// lex the remainder of the line by recursion-free continuation:
			// simplest is to find the delimiter line and cut it out.
			let bodyEnd = bodyFrom;
			let found = false;
			while (bodyEnd <= input.length) {
				const nl = input.indexOf("\n", bodyEnd);
				const stop = nl === -1 ? input.length : nl;
				const line = quoted ? input.slice(bodyEnd, stop) : input.slice(bodyEnd, stop).replace(/^\t+/, "");
				if (delim !== "" && line === delim) {
					found = true;
					bodyEnd = nl === -1 ? input.length : nl + 1; // lex resumes AFTER the delimiter line
					break;
				}
				if (nl === -1) break;
				bodyEnd = nl + 1;
			}
			if (found && bodyEnd > 0) {
				// continue lexing after the delimiter line, keeping this
				// token stream flat
				const rest = lex(input.slice(bodyEnd));
				const head = lex(input.slice(i, lineEnd + 1));
				for (const t of head) toks.push(t);
				for (const t of rest) toks.push(t);
				return toks;
			}
			// no delimiter line: treat the whole tail as the heredoc body
			const head2 = lex(input.slice(i, lineEnd + 1));
			for (const t of head2) toks.push(t);
			return toks;
		}
		// a word: up to the next whitespace, quote, comment, op or redirect
		let word = "";
		while (i < input.length) {
			const w = input[i];
			if (w === " " || w === "\t" || w === "\r" || w === "\n") break;
			if (w === "'" || w === '"' || w === "`") break;
			if (w === "\\" && i + 1 < input.length) {
				word += input.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (w === "#") break;
			if (isOpStart(w)) break;
			if (w === "$" && input.startsWith("$((", i)) break;
			if (w === "$" && input[i + 1] === "(") break;
			if (w === "(" || w === ")" || w === "{") break;
			if (w === ">" || w === "<") {
				// a redirection glued to the word (2>&1, cmd>log): end the
				// word; the redirect (with any & it swallows) is lexed next
				break;
			}
			word += w;
			i += 1;
		}
		// the redirect itself: >, >>, >&, <&, N>&M — never a background &
		if (input[i] === ">" || input[i] === "<") {
			let j = i;
			if (input[j + 1] === input[j]) j++; // >> <<
			if (input[j + 1] === "&") {
				j++;
				while (j + 1 < input.length && /[0-9-]/.test(input[j + 1])) j++;
			}
			pushOp(input.slice(i, j + 1), false);
			i = j + 1;
			continue;
		}
		if (word !== "") pushWord(word);
		else i += 1;
	}
	return toks;
}

// --- command position -----------------------------------------------------
//
// A word at a command position may still be a prefix assignment
// (`NAME=…`), a wrapper (command/builtin/exec/env/nice/sudo/timeout, env's
// own assignments included) or a wrapper's option — the command is the
// first word after all of those.

interface CmdWord {
	index: number;
	text: string;
	args: string[]; // the raw words that follow it (no ops)
}

// WRAPPER_VALUE_OPTS: a wrapper's short options that take their own
// word as a value (owner plan-review #6: skip a wrapper's options, then
// judge the real command) — the value word is skipped with its option.
const WRAPPER_VALUE_OPTS: Record<string, string[]> = {
	timeout: ["s", "k", "signal", "kill-after"],
	nice: ["n"],
	sudo: ["u", "g"],
	env: ["u"],
};

function commandWords(toks: Token[]): CmdWord[] {
	const out: CmdWord[] = [];
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i];
		if (t.kind !== "word" || !t.cmdPos) continue;
		let j = i;
		// prefix assignments and wrappers: assignments skip, a wrapper
		// skips its options (and each value option's value word), and
		// `timeout` additionally skips its DURATION operand — the first
		// word after its options. Wrappers may chain (timeout 10s nice …).
		for (;;) {
			const w = toks[j];
			if (!w || w.kind !== "word") break;
			if (ASSIGNMENT.test(w.text)) {
				j++;
				continue;
			}
			const name = strip(w.text);
			if (!WRAPPERS.has(name)) break;
			j++;
			// a wrapper's options are skipped before its command; an option
			// in WRAPPER_VALUE_OPTS takes its value word with it
			for (;;) {
				const o = toks[j];
				if (!o || o.kind !== "word") break;
				const text = strip(o.text);
				if (text !== "-" && text.startsWith("-")) {
					j++;
					const letter = text.replace(/^-+/, "");
					if ((WRAPPER_VALUE_OPTS[name] || []).includes(letter) && toks[j] && toks[j].kind === "word") {
						j++;
					}
					continue;
				}
				break;
			}
			// `timeout`'s DURATION operand: the first word after the options
			if (name === "timeout" && toks[j] && toks[j].kind === "word") j++;
			continue;
		}
		const cmd = toks[j];
		if (!cmd || cmd.kind !== "word") continue;
		const args: string[] = [];
		let k = j + 1;
		while (toks[k] && toks[k].kind === "word") {
			args.push(toks[k].text);
			k++;
		}
		out.push({ index: j, text: cmd.text, args });
		i = Math.max(i, j); // the command word is not itself re-judged
	}
	return out;
}

function strip(word: string): string {
	return word.replace(/^['"]|['"]$/g, "");
}

export interface CommandSegment {
	dir: string;
	argv: string[];
}

export function parseCommandSegments(command: string, startDir: string): CommandSegment[] {
	if (typeof command !== "string" || command === "") return [];
	const cmds = commandWords(lex(command));
	const out: CommandSegment[] = [];
	let dir = path.resolve(startDir);
	for (const c of cmds) {
		const argv = [strip(c.text), ...c.args.map(strip)];
		if (argv[0] === "cd") {
			const target = argv.slice(1).find((a) => !a.startsWith("-"));
			if (target && !/[$`]/.test(target)) dir = path.resolve(dir, target);
			continue;
		}
		out.push({ dir, argv });
	}
	return out;
}
