import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommandSegments } from '../../src/pi-extensions/policy/guard-rules.ts';
const guardRoot = "/caps/repos/r";
test("parseCommandSegments: a leading cd sets the effective directory", () => {
	const segs = parseCommandSegments("cd repos/r && go test ./... > l 2>&1; echo exit=$?", "/caps");
	assert.equal(segs.length, 2, JSON.stringify(segs));
	assert.deepEqual(segs[0], { dir: "/caps/repos/r", argv: ["go", "test", "./..."] });
	assert.equal(segs[1].dir, "/caps/repos/r");
	assert.deepEqual(segs[1].argv, ["echo", "exit=$?"]);
});

test("parseCommandSegments: assignments and wrappers are not the command word", () => {
	assert.deepEqual(parseCommandSegments("GOWORK=off go test ./... -count=1", guardRoot), [
		{ dir: guardRoot, argv: ["go", "test", "./...", "-count=1"] },
	]);
	assert.deepEqual(parseCommandSegments("timeout 10s nice -n 5 go test ./...", guardRoot), [
		{ dir: guardRoot, argv: ["go", "test", "./..."] },
	]);
});

test("parseCommandSegments: an unresolvable cd target is not guessed", () => {
	const segs = parseCommandSegments('cd "$PF_CAPSULE/repos/r" && go test ./...', "/caps");
	assert.equal(segs.length, 1);
	assert.equal(segs[0].dir, "/caps");
});
