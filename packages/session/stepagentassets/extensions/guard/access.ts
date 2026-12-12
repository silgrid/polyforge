// access.ts: the step's access as the guard enforces it on a pi step
// (polyforge#286 dev.31; auth-model §2.3). The engine compiles the lane's
// `access` (packages/session/src/access compileStep) and hands a pi step the
// result in PF_STEP_ACCESS — set only when there is something to enforce:
//
//   files read-only — an edit or write under <capsule>/repos is blocked
//                     (readOnlyRoots); artifacts/ stays writable;
//   files workspace — an edit or write outside the capsule is blocked
//                     (writeRoots);
//   deny            — a bash command one of the denied actions' globs
//                     matches is blocked, segment by segment, by the
//                     station's own matcher: match.ts is a byte copy of
//                     session/src/access/match.ts over this directory's
//                     rules.ts segmenter (guard-access.test.ts holds the
//                     copy to its source).
//
// Every refusal starts with ACCESS_BLOCKED. Soft by design: only the file
// tools' writes and direct commands are judged — a write a command makes,
// or a command run indirectly (a script, bash -c), is not seen. A value
// the guard cannot read fails closed: every write and command is refused
// except `pf step …`, so the step can still ask or hand off.

import * as fs from "node:fs";
import * as path from "node:path";
import { matchWith, type GlobAction } from "./match.ts";
import { parseCommandSegments } from "./rules.ts";

/** The environment variable the engine sets (session/src/access/pi.ts EnvStepAccess). */
export const ENV_STEP_ACCESS = "PF_STEP_ACCESS";

/** Every refusal's opening words. */
export const ACCESS_BLOCKED = "step access: blocked";

/** PF_STEP_ACCESS version 1 (session/src/access/types.ts PiStepPolicy). */
export interface StepAccessPolicy {
	version: 1;
	files: string;
	/** null: a write may land anywhere; else under one of these roots */
	writeRoots: string[] | null;
	/** no write may land under one of these roots */
	readOnlyRoots: string[];
	/** the denied actions, each with its command globs */
	deny: GlobAction[];
}

export type AccessPolicy = { ok: true; policy: StepAccessPolicy | undefined } | { ok: false; why: string };

export type AccessVerdict = { block: true; reason: string } | undefined;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** PF_STEP_ACCESS read: unset or empty is no policy; anything but a version 1 policy is unreadable. */
export function readAccessPolicy(raw: string | undefined): AccessPolicy {
	if (raw === undefined || raw === "") return { ok: true, policy: undefined };
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch (e) {
		return { ok: false, why: `not JSON (${(e as Error).message})` };
	}
	const p = v as Partial<StepAccessPolicy> | null;
	if (p === null || typeof p !== "object" || Array.isArray(p)) return { ok: false, why: "not an object" };
	if (p.version !== 1) return { ok: false, why: `version ${JSON.stringify(p.version)} is not 1` };
	if (typeof p.files !== "string") return { ok: false, why: "files is not a string" };
	if (p.writeRoots !== null && !strings(p.writeRoots)) return { ok: false, why: "writeRoots is neither null nor a list of paths" };
	if (!strings(p.readOnlyRoots)) return { ok: false, why: "readOnlyRoots is not a list of paths" };
	if (!Array.isArray(p.deny) || !p.deny.every((a) => a && typeof a.action === "string" && strings(a.globs))) {
		return { ok: false, why: "deny is not a list of actions with globs" };
	}
	return { ok: true, policy: p as StepAccessPolicy };
}

// realish resolves a path's symlinks as far as it exists: the deepest
// existing ancestor's real path, the rest appended (a new file's parent
// may not exist yet).
function realish(p: string): string {
	const rest: string[] = [];
	let d = path.resolve(p);
	for (;;) {
		try {
			return path.join(fs.realpathSync(d), ...rest.reverse());
		} catch {
			const parent = path.dirname(d);
			if (parent === d) return path.join(d, ...rest.reverse());
			rest.push(path.basename(d));
			d = parent;
		}
	}
}

function within(root: string, p: string): boolean {
	return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function unreadable(a: { ok: false; why: string }): { block: true; reason: string } {
	return {
		block: true,
		reason:
			`${ACCESS_BLOCKED} — PF_STEP_ACCESS cannot be read (${a.why}): every file write and every command but \`pf step\` ` +
			"is refused. Do not retry; hand off `blocked` and quote this message.",
	};
}

/** The verdict on an edit or write of absTarget (already resolved against the tool's working directory). */
export function judgeWrite(a: AccessPolicy, absTarget: string): AccessVerdict {
	if (!a.ok) return unreadable(a);
	const p = a.policy;
	if (p === undefined) return undefined;
	const target = realish(absTarget);
	for (const root of p.readOnlyRoots) {
		if (within(realish(root), target)) {
			return {
				block: true,
				reason:
					`${ACCESS_BLOCKED} — this step's access is files: read-only: it does not change the task repositories under ${root} ` +
					`(${absTarget}). Write what you produce under artifacts/ instead; do not retry this write or work around it.`,
			};
		}
	}
	if (p.writeRoots !== null && !p.writeRoots.some((root) => within(realish(root), target))) {
		return {
			block: true,
			reason:
				`${ACCESS_BLOCKED} — this step's access is files: workspace: the file tools write only inside ${p.writeRoots.join(", ")} ` +
				`(${absTarget} is outside). Do not retry this write or work around it.`,
		};
	}
	return undefined;
}

/** The verdict on a bash command. */
export function judgeCommand(a: AccessPolicy, command: string): AccessVerdict {
	if (!a.ok) {
		const segments = parseCommandSegments(command, "/");
		if (segments.length > 0 && segments.every((s) => s.argv[0] === "pf" && s.argv[1] === "step")) return undefined;
		return unreadable(a);
	}
	const p = a.policy;
	if (p === undefined || p.deny.length === 0) return undefined;
	const [hit] = matchWith(parseCommandSegments, command, p.deny);
	if (hit === undefined) return undefined;
	return {
		block: true,
		reason:
			`${ACCESS_BLOCKED} — this step's access denies \`${hit.action}\`: the command segment \`${hit.segment}\` matches ` +
			`\`${hit.glob}\`. Do not retry it or work around it; if the step cannot be finished without it, hand off \`blocked\` and say so.`,
	};
}
