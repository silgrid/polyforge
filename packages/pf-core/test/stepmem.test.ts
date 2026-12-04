// stepmem (polyforge#286 dev.29 K0; Go: internal/common/stepmem, its TestSecretValueDefect and TestCheck ported
// case for case): the one memory a step writes — its experience.wrap summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BodyMax, MaxTags, TitleRunes, WrapType, check, idempotencyKey, secretValueDefect } from '../src/stepmem/index.ts';

test('TestSecretValueDefect', { timeout: 5_000 }, () => {
  for (const ok of [
    'TestShutdownLateBoundRecoveryStaysRecovering failed under load',
    'see internal/polyforge/daemon/TestStepRoutesResolveTheSpawnedStepAndRefusesForgedWorkItems',
    'the key lives in ~/.config/polyforge/cli.toml (api_key=${PF_API_KEY})',
    'commit 4493407e2f0c9a1b5d6e7f8a9b0c1d2e3f4a5b6c and uuid 3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    'secret: os.Getenv("PF_API_KEY")',
    'very_long_snake_case_identifier_that_is_still_not_a_secret_value',
  ]) {
    assert.equal(secretValueDefect(ok), '', `${JSON.stringify(ok)} refused`);
  }
  for (const bad of [
    'key sk-ant-api03-Zx9Qw2Er5Ty8Ui1Op4As7Df0Gh3Jk6Lz',
    'token ghp_abcdefghijklmnopqrstuvwxyz0123',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'AKIAIOSFODNN7EXAMPLE',
    'blob Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZX',
  ]) {
    assert.notEqual(secretValueDefect(bad), '', `${JSON.stringify(bad)} passed`);
  }
});

test('TestCheck', { timeout: 5_000 }, () => {
  assert.equal(check('experience.wrap', 'proj#1: done', ['policy-proposal'], 'body'), '');
  for (const [want, args] of Object.entries({
    'only its experience.wrap': ['experience.debug', 't', '', 'b'],
    'title is required': [WrapType, ' ', '', 'b'],
    'one line': [WrapType, 'a\nb', '', 'b'],
    'body is empty': [WrapType, 't', '', ' '],
    'at most 2048': [WrapType, 't', '', 'x'.repeat(2049)],
    'not a plain name': [WrapType, 't', 'bad tag', 'b'],
  })) {
    const tags = args[2] !== '' ? [args[2]] : null;
    const why = check(args[0], args[1], tags, args[3]);
    assert.ok(why.includes(want), `${JSON.stringify(args)}: ${JSON.stringify(why)}, want ${JSON.stringify(want)}`);
  }
});

test('Go wording, limits and byte/rune counting', { timeout: 5_000 }, () => {
  assert.equal(WrapType, 'experience.wrap');
  assert.deepEqual([BodyMax, TitleRunes, MaxTags], [2048, 200, 8]);
  assert.equal(check('x\ty', 't', null, 'b'), 'a workflow step writes only its experience.wrap summary (got type "x\\ty")');
  // the title is trimmed the Go way (U+0085 is space to Go, U+FEFF is not)
  assert.equal(check(WrapType, '\u0085', null, 'b'), 'a title is required');
  assert.equal(check(WrapType, '\ufeff', null, 'b'), '');
  assert.equal(check(WrapType, 'a\rb', null, 'b'), 'the title must be one line');
  assert.equal(check(WrapType, '界'.repeat(200), null, 'b'), '');
  assert.equal(check(WrapType, '界'.repeat(201), null, 'b'), 'the title exceeds 200 characters');
  assert.equal(check(WrapType, 't', null, '界'.repeat(683)), 'the body is 2049 bytes (at most 2048)');
  assert.equal(check(WrapType, 't', Array(9).fill('a'), 'b'), 'more than 8 tags');
  assert.equal(check(WrapType, 't', ['ok', 'x'.repeat(65)], 'b'), `tag "${'x'.repeat(65)}" is not a plain name`);
  assert.equal(check(WrapType, 't', ['a.b_c-D9'], 'ghp_abcdefghijklmnopqrstuvwxyz0123'),
    'the memory looks like it carries a credential value — name where the secret lives, never the value');
  assert.equal(secretValueDefect('Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZX'),
    'the memory carries a long high-entropy token — name where the secret lives, never the value');
  assert.equal(idempotencyKey('wi_1', 'build', 3), 'pf-step-memory:wi_1:build:3');
});
