import * as path from "node:path";
// Words keep their raw text: a `sleep 1m` trigger and a `trap 'kill …'` argument are read from it.

interface Token {
	kind: "op" | "word";
	text: string; // the quotes kept
	op: string; // the operator, ops only
	cmdPos: boolean;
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
	// Whether the next word may begin a command.
	let opensAtWord = true;
	const pushWord = (text: string) => {
		const bare = text.replace(/^['"]|['"]$/g, "");
		toks.push({ kind: "word", text, op: "", cmdPos: opensAtWord });
		// A resumer keyword keeps the command position open for the word that follows it.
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
			i += 2;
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
			// Only from a word start.
			if (!opensAtWord && toks.length > 0) {
				const prev = toks[toks.length - 1];
				if (prev.kind === "word" && !/[ \t]/.test(input[Math.max(0, i) - 1] ?? " ")) {
					// mid-word `#` (a#b)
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
			pushOp("(", true); // scanned flat, like a group
			i += 2;
			continue;
		}
		if (c === "`") {
			pushOp("(", true); // scanned flat
			i += 1;
			continue;
		}
		if (c === "(" || c === "{") {
			pushOp(c, true);
			i += 1;
			continue;
		}
		if (c === ")" || c === "}") {
			pushOp(c, true); // `( … ) &`
			i += 1;
			continue;
		}
		if (isOpStart(c)) {
			if (c === "\n") {
				pushOp("\n");
				i += 1;
				continue;
			}
			// Redirections swallow their `&` (>&, <&, N>&M).
			if (c === "&") {
				if (input[i + 1] === "&") {
					pushOp("&&", true);
					i += 2;
					continue;
				}
				if (input[i + 1] === ">") {
					// &> or &>>: a redirection, never a background marker
					i += input[i + 2] === ">" ? 3 : 2;
					pushWord("&>");
					continue;
				}
				pushOp("&", true); // the background marker (`a & wait`)
				i += 1;
				continue;
			}
			if (c === "|" && input[i + 1] === "&") {
				pushOp("|&", true);
				i += 2;
				continue;
			}
			if (c === "|" && input[i + 1] === "|") {
				pushOp("||", true);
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
			// heredoc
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
			// The rest of the line holds other tokens; the body follows the next newline.
			let lineEnd = input.indexOf("\n", i);
			if (lineEnd === -1) lineEnd = input.length;
			const bodyFrom = lineEnd + 1;
			let bodyEnd = bodyFrom;
			let found = false;
			while (bodyEnd <= input.length) {
				const nl = input.indexOf("\n", bodyEnd);
				const stop = nl === -1 ? input.length : nl;
				const line = quoted ? input.slice(bodyEnd, stop) : input.slice(bodyEnd, stop).replace(/^\t+/, "");
				if (delim !== "" && line === delim) {
					found = true;
					bodyEnd = nl === -1 ? input.length : nl + 1;
					break;
				}
				if (nl === -1) break;
				bodyEnd = nl + 1;
			}
			if (found && bodyEnd > 0) {
				// This token stream stays flat.
				const rest = lex(input.slice(bodyEnd));
				const head = lex(input.slice(i, lineEnd + 1));
				for (const t of head) toks.push(t);
				for (const t of rest) toks.push(t);
				return toks;
			}
			// No delimiter line: the whole tail is the body.
			const head2 = lex(input.slice(i, lineEnd + 1));
			for (const t of head2) toks.push(t);
			return toks;
		}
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
				// Glued to the word (2>&1, cmd>log): the redirect, with any & it swallows, is lexed next.
				break;
			}
			word += w;
			i += 1;
		}
		// >, >>, >&, <&, N>&M: never a background &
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

// The command is the first word after any prefix assignments, wrappers and wrapper options.

interface CmdWord {
	index: number;
	text: string;
	args: string[]; // the raw words that follow it
}

// A wrapper's options that take the next word as their value.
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
		// `timeout` also takes its DURATION, the first word after its options. Wrappers may chain (timeout 10s nice …).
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
