import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { compileStep, matchCommand, expandActions, type Action } from "../../src/access/index.ts";
import { registerPolicy } from '../../src/pi-extensions/policy/index.ts';
import { BLOCKED as ACCESS_BLOCKED } from '../../src/pi-extensions/policy/policy.ts';
import { matchWith } from '../../src/pi-extensions/policy/match.ts';
import { parseCommandSegments } from '../../src/pi-extensions/policy/guard-rules.ts';
import { cleanup, procEnviron, tempDir } from '../runtime-spawn/helpers.ts';
import { gateCapsule, launchStep } from '../runtime-spawn/gates.ts';

const T = { timeout: 30_000 };
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function loadGuard(env: NodeJS.ProcessEnv): Record<string, Handler> {
	const handlers: Record<string, Handler> = {};
	const pi = { on: (name: string, h: Handler) => (handlers[name] = h), registerCommand: () => {} };
	registerPolicy(pi as never, env);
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
		assert.ok(r.reason.startsWith(ACCESS_BLOCKED + ":"), r.reason);
		assert.match(r.reason, /read-only/);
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
		assert.ok(r?.block && r.reason.startsWith(ACCESS_BLOCKED + ":"), `${p}: ${r?.reason}`);
		assert.match(r.reason, /outside/);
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
		assert.ok(r.reason.includes(action), r.reason);
	}
	for (const command of ["git status", "git log --oneline -3", "echo git push", "docker build .", "git pushy"]) {
		assert.equal(await call(h, "bash", { command }, cap), undefined, command);
	}
	// no files value: every write passes
	assert.equal(await call(h, "write", { path: "/tmp/elsewhere.txt" }, cap), undefined);
 });

test('malformed step access refuses policy startup', T, () => {
	for (const raw of ["{not json", '{"version":2,"files":"any","writeRoots":null,"readOnlyRoots":[],"deny":[]}',
		'{"version":1,"files":"read-only","writeRoots":null,"readOnlyRoots":"x","deny":[]}', "[]", "null"]) {
  assert.throws(() => loadGuard({ PF_STEP_ACCESS: raw }));
  }
});

test('policy and station agree on command segments and denied actions', T, () => {
	const fixture = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/session/test/fixtures/access-commands.json"), "utf8")) as {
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

test("black box: the live Pi step carries PF_STEP_ACCESS, and the guard over that value blocks repos/ and git push", { timeout: 120_000 }, async (t) => {
	const wi = `wi_access_${process.pid}`;
	const c = await gateCapsule(t, wi);
	for (const d of ["repos/app", "artifacts"]) fs.mkdirSync(path.join(c.dir, d), { recursive: true });
  const state = await tempDir(t);
  const step = await launchStep(c.dir, wi, state, 'm-access', 'pi', [], { files: 'read-only', deny: ['push'] });
  cleanup(t, step.stop);
  const environ = await procEnviron(step.pid);
	assert.equal(environ.PF_STEP_ACCESS, compileStep({ files: "read-only", deny: ["push"] }, "pi", { capsuleDir: c.dir }).env);
	const guard = loadGuard({ PF_STEP_ACCESS: environ.PF_STEP_ACCESS });
	const write = await call(guard, "write", { path: "repos/app/x.ts" }, c.dir);
	assert.ok(write?.block && write.reason.startsWith(ACCESS_BLOCKED), write?.reason);
	assert.equal(await call(guard, "write", { path: "artifacts/review.md" }, c.dir), undefined);
	const push = await call(guard, "bash", { command: "git -C repos/app push origin HEAD:main" }, c.dir);
	assert.equal(push, undefined, "appendix A v1: `git -C x push` is not a direct form (fixture note); the plain form is");
	const plain = await call(guard, "bash", { command: "cd repos/app && git push origin HEAD:main" }, c.dir);
	assert.ok(plain?.block && plain.reason.startsWith(ACCESS_BLOCKED), plain?.reason);
  step.stop();
  const next = await launchStep(c.dir, wi, state, 'm-access');
  cleanup(t, next.stop);
  assert.equal('PF_STEP_ACCESS' in await procEnviron(next.pid), false);
});
