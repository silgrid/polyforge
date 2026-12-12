// carries: packages/harness/stepagentassets/extensions/guard/access.ts, packages/harness/stepagentassets/extensions/guard/match.ts, packages/harness/stepagentassets/extensions/guard/index.ts
//
// guard-access.test.ts: the step's access as the guard enforces it on a pi step (polyforge#286 dev.31
// AUTH-STEP-RUN; auth-model §2.3). PF_STEP_ACCESS is the engine's compiled policy (@polyforge/harness/access
// compileStep): read-only blocks an edit/write under <capsule>/repos (artifacts/ stays writable), workspace blocks a
// write outside the capsule, a deny hit blocks the bash command; every refusal starts with `step access: blocked`.
// The command matcher is the station's own: match.ts is a byte copy of harness/src/access/match.ts over the guard's
// rules.ts segmenter, held to the same command fixture as the station. The last case is the black box: the real pi
// spawner derives fakepi, and the PF_STEP_ACCESS its live process carries is what the guard enforces.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compileStep, matchCommand, expandActions, type Action } from "@polyforge/harness/access";
import { createStepGuard } from "../../../harness/stepagentassets/extensions/guard/index.ts";
import { ACCESS_BLOCKED, readAccessPolicy } from "../../../harness/stepagentassets/extensions/guard/access.ts";
import { matchWith } from "../../../harness/stepagentassets/extensions/guard/match.ts";
import { parseCommandSegments } from "../../../harness/stepagentassets/extensions/guard/rules.ts";
import { PiSpawner } from "../../src/runtime/spawn/index.ts";
import { cleanup, fakepiWrapper, procEnviron, tempDir, tokenOpts } from "../runtime-spawn/helpers.ts";
import { gateCapsule, journalTo } from "../runtime-spawn/gates.ts";

const T = { timeout: 30_000 };
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function loadGuard(env: NodeJS.ProcessEnv): Record<string, Handler> {
	const handlers: Record<string, Handler> = {};
	const pi = { on: (name: string, h: Handler) => (handlers[name] = h), registerCommand: () => {} };
	createStepGuard({ env })(pi as never);
	return handlers;
}

function capsule(t: TestContext): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-access-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	for (const d of ["repos/app/src", "artifacts", "workflows"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
	return dir;
}

const call = (h: Record<string, Handler>, toolName: string, input: Record<string, unknown>, cwd: string) =>
	h["tool_call"]!({ toolName, input }, { cwd, hasUI: false }) as Promise<{ block: true; reason: string } | undefined>;

function policyEnv(access: { files?: "any" | "workspace" | "read-only"; network?: "open" | "off"; deny?: Action[] }, capsuleDir: string) {
	const env = compileStep(access, "pi", { capsuleDir }).env;
	assert.ok(env, "precondition: the access has something to enforce on pi");
	return { PF_STEP_ACCESS: env };
}

test("read-only: an edit or write under repos/ is blocked, artifacts/ and the capsule stay writable", T, async (t) => {
	const cap = capsule(t);
	const h = loadGuard(policyEnv({ files: "read-only" }, cap));
	for (const [tool, p, cwd] of [
		["write", "repos/app/src/new.ts", cap],
		["edit", path.join(cap, "repos", "app", "README.md"), "/"],
		["write", "src/x.ts", path.join(cap, "repos", "app")],
		["edit", "../app/src/../x.go", path.join(cap, "repos", "app", "src")],
		["write", path.join(cap, "repos"), cap],
	] as const) {
		const r = await call(h, tool, { path: p }, cwd);
		assert.ok(r?.block, `${tool} ${p} from ${cwd} is blocked`);
		assert.ok(r.reason.startsWith(ACCESS_BLOCKED + " — "), r.reason);
		assert.match(r.reason, /files: read-only/);
		assert.match(r.reason, /artifacts\//);
	}
	for (const [tool, p] of [["write", "artifacts/review.md"], ["edit", "workflows/notes.md"], ["write", path.join(cap, "reposx", "a")]] as const) {
		assert.equal(await call(h, tool, { path: p }, cap), undefined, `${tool} ${p} passes`);
	}
	// a symlink out of artifacts/ into repos/ is judged where it lands
	fs.symlinkSync(path.join(cap, "repos", "app"), path.join(cap, "artifacts", "app-link"));
	assert.ok((await call(h, "write", { path: "artifacts/app-link/src/y.ts" }, cap))?.block, "a symlinked parent is resolved");
	// other tools are not the access's: read stays open, bash without a deny hit passes
	assert.equal(await call(h, "read", { path: "repos/app/README.md" }, cap), undefined);
	assert.equal(await call(h, "bash", { command: "git -C repos/app status" }, cap), undefined);
});

test("workspace: a write outside the capsule is blocked, anywhere inside passes", T, async (t) => {
	const cap = capsule(t);
	const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-access-out-")));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	const h = loadGuard(policyEnv({ files: "workspace" }, cap));
	for (const p of [path.join(outside, "x.txt"), "../escape.txt", path.join(outside, "deep", "new", "file.md")]) {
		const r = await call(h, "write", { path: p }, cap);
		assert.ok(r?.block && r.reason.startsWith(ACCESS_BLOCKED + " — "), `${p}: ${r?.reason}`);
		assert.match(r.reason, /files: workspace/);
	}
	for (const p of ["repos/app/src/a.ts", "artifacts/a.md", path.join(cap, "z", "new.txt")]) {
		assert.equal(await call(h, "edit", { path: p }, cap), undefined, p);
	}
});

test("deny: a command a denied action matches is blocked with its action, segment and glob; others pass", T, async (t) => {
	const cap = capsule(t);
	const h = loadGuard(policyEnv({ deny: ["push", "cmd:docker push *"] }, cap));
	for (const [command, action] of [
		["git push origin main", "push"],
		["cd repos/app && git push", "push"],
		["npm test && timeout 60 git push -u origin HEAD", "push"],
		["nohup gh pr create --fill", "push"],
		["docker build . && docker push reg/img:1", "cmd:docker push *"],
	]) {
		const r = await call(h, "bash", { command }, cap);
		assert.ok(r?.block, command);
		assert.ok(r.reason.startsWith(`${ACCESS_BLOCKED} — this step's access denies \`${action}\``), r.reason);
	}
	for (const command of ["git status", "git log --oneline -3", "echo git push", "docker build .", "git pushy"]) {
		assert.equal(await call(h, "bash", { command }, cap), undefined, command);
	}
	// no files value: every write passes
	assert.equal(await call(h, "write", { path: "/tmp/elsewhere.txt" }, cap), undefined);
	// the guard's own rules still apply after the access passed the command
	const bg = await call(h, "bash", { command: "sleep 30" }, cap);
	assert.ok(bg?.block && bg.reason.startsWith("step guard: blocked"), bg?.reason);
});

test("no PF_STEP_ACCESS: the access blocks nothing (an undeclared step is the guard of dev.30)", T, async (t) => {
	const cap = capsule(t);
	for (const env of [{}, { PF_STEP_ACCESS: "" }]) {
		const h = loadGuard(env);
		assert.equal(await call(h, "write", { path: "repos/app/x.ts" }, cap), undefined);
		assert.equal(await call(h, "bash", { command: "git push" }, cap), undefined);
	}
	assert.deepEqual(readAccessPolicy(undefined), { ok: true, policy: undefined });
});

test("an unreadable PF_STEP_ACCESS fails closed: every write and command is refused but `pf step`", T, async (t) => {
	const cap = capsule(t);
	for (const raw of ["{not json", '{"version":2,"files":"any","writeRoots":null,"readOnlyRoots":[],"deny":[]}',
		'{"version":1,"files":"read-only","writeRoots":null,"readOnlyRoots":"x","deny":[]}', "[]", "null"]) {
		assert.equal(readAccessPolicy(raw).ok, false, raw);
		const h = loadGuard({ PF_STEP_ACCESS: raw });
		for (const [tool, input] of [["write", { path: "artifacts/a.md" }], ["edit", { path: "repos/app/a" }], ["bash", { command: "ls" }],
			["bash", { command: "pf step handoff --status done && rm -rf repos" }]] as const) {
			const r = await call(h, tool, input, cap);
			assert.ok(r?.block && r.reason.startsWith(ACCESS_BLOCKED + " — PF_STEP_ACCESS"), `${raw} ${tool}: ${r?.reason}`);
		}
		for (const command of ["pf step handoff --status blocked --body @artifacts/b.md", "pf step note --kind risk --title why"]) {
			assert.equal(await call(h, "bash", { command }, cap), undefined, `${raw}: ${command} stays open, so the step can report`);
		}
	}
});

test("match.ts is harness/src/access/match.ts byte for byte, and the guard matches the station's fixture as the station does", T, () => {
	const copy = path.join(repoRoot, "packages/harness/stepagentassets/extensions/guard/match.ts");
	const source = path.join(repoRoot, "packages/harness/src/access/match.ts");
	assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(source, "utf8"),
		"the guard's match.ts drifted: cp packages/harness/src/access/match.ts packages/harness/stepagentassets/extensions/guard/match.ts");
	const fixture = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/harness/test/fixtures/access-commands.json"), "utf8")) as {
		cases: { command: string; hits: string[] }[];
	};
	assert.ok(fixture.cases.length >= 50);
	const all = expandActions(["push", "destructive", "install"]);
	for (const c of fixture.cases) {
		const hits = matchWith(parseCommandSegments, c.command, all);
		assert.deepEqual(hits.map((x) => x.action), c.hits, c.command);
		assert.deepEqual(hits, matchCommand(c.command, all), c.command);
	}
});

test("black box: the pi spawner's live fakepi carries PF_STEP_ACCESS, and the guard over that value blocks repos/ and git push", { timeout: 120_000 }, async (t) => {
	const wi = `wi_access_${process.pid}`;
	const c = await gateCapsule(t, wi);
	for (const d of ["repos/app", "artifacts"]) fs.mkdirSync(path.join(c.dir, d), { recursive: true });
	const sp = new PiSpawner({ piBin: await fakepiWrapper(await tempDir(t), c.plans), machineID: "m-access" }, tokenOpts());
	const h = await sp.spawn(new AbortController().signal, {
		workItemID: wi, capsuleDir: c.dir, sessionHandle: "fp", spawnN: 1, stepID: "review", round: 1,
		initialPrompt: "begin the step", journal: journalTo(c, "review", 1, "pi"),
		access: { files: "read-only", deny: ["push"] },
	});
	cleanup(t, () => h.terminate(3_000).catch(() => {}));
	const environ = await procEnviron(h.pid());
	assert.equal(environ.PF_STEP_ACCESS, compileStep({ files: "read-only", deny: ["push"] }, "pi", { capsuleDir: c.dir }).env);
	const guard = loadGuard({ PF_STEP_ACCESS: environ.PF_STEP_ACCESS });
	const write = await call(guard, "write", { path: "repos/app/x.ts" }, c.dir);
	assert.ok(write?.block && write.reason.startsWith(ACCESS_BLOCKED), write?.reason);
	assert.equal(await call(guard, "write", { path: "artifacts/review.md" }, c.dir), undefined);
	const push = await call(guard, "bash", { command: "git -C repos/app push origin HEAD:main" }, c.dir);
	assert.equal(push, undefined, "appendix A v1: `git -C x push` is not a direct form (fixture note); the plain form is");
	const plain = await call(guard, "bash", { command: "cd repos/app && git push origin HEAD:main" }, c.dir);
	assert.ok(plain?.block && plain.reason.startsWith(ACCESS_BLOCKED), plain?.reason);
	// an undeclared step's live process carries none
	const h2 = await sp.spawn(new AbortController().signal, {
		workItemID: wi, capsuleDir: c.dir, sessionHandle: "fp", spawnN: 2, stepID: "review", round: 1,
		initialPrompt: "begin the step", journal: journalTo(c, "review", 2, "pi"),
	});
	cleanup(t, () => h2.terminate(3_000).catch(() => {}));
	assert.equal("PF_STEP_ACCESS" in (await procEnviron(h2.pid())), false);
});
