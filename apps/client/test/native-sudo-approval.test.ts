import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { rootFetchSetup } from '../src/main/root-setup-staging.ts';
import { approveNativeRootSetup, type SetupChannel } from '../src/main/native-sudo-approval.ts';

const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), origin: 'https://fixture.invalid', keyId: 'fixture', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const sha256 = 'a'.repeat(64);
const payload = Buffer.from(JSON.stringify({ ...selection, sha256, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z' }));
const envelope = Buffer.from(JSON.stringify({ key: channel.keyId, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }));
const url = `${channel.origin}/channels/rc/bundle/linux-amd64/${selection.version}/polyforge-host-${selection.version}-linux-amd64.tar`;
const login = { name: 'fixture', uid: '1000', home: '/home/fixture' };
const target = { user: 'fixture', host: 'fixture.invalid', port: 22 };
const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture' };
const prepare = () => rootFetchSetup(channel)({ channel, selection, sha256, url, envelope }, login, selection.version);

test('one approval frame, a dedicated input channel, and exact completion only', async () => {
  const setup = prepare();
  const token = Buffer.from('generated-non-secret-fixture');
  let writes = 0;
  let buffer: Buffer | null | undefined;
  const fixture: SetupChannel = async (request, argv, output) => {
    assert.equal(request.setup, setup);
    assert.deepEqual(request.target, target);
    assert.deepEqual(request.hostKey, hostKey);
    assert.deepEqual(argv.slice(0, 10), ['/usr/bin/sudo', '-k', '-S', '-p', '', '--', '/usr/bin/python3', '-I', '-S', '-c']);
    assert(!argv.join(' ').includes(token.toString()));
    return {
      async end(line) {
        writes++;
        buffer = line;
        assert.deepEqual(line, Buffer.from('generated-non-secret-fixture\n'));
        const transcript = Buffer.from(setup.receipt);
        output('stdout', transcript.subarray(0, 13));
        output('stdout', transcript.subarray(13));
      },
      done: Promise.resolve(0), close() {},
    };
  };
  assert.equal(await approveNativeRootSetup({ setup, target, hostKey }, () => true, async () => ({ kind: 'password', bytes: token }), fixture), 'completed');
  assert.equal(writes, 1);
  assert(token.every(byte => byte === 0));
  assert(buffer?.every(byte => byte === 0));
  assert.equal(await approveNativeRootSetup({ setup, target, hostKey }, () => true, async () => {
    assert.fail('a dispatched setup must not prompt again');
  }, fixture), 'unknown');
  assert.equal(writes, 1);
});

test('only a pre-dispatch cancellation is declined; output, transport, and timeout failures are not replays', async () => {
  for (const [transcript, stderr, code, take] of [
    ['', '', 0, 'unknown'], ['', 'fixed denied-looking fixture', 1, 'unknown'], ['receipt', '', null, 'unknown'],
    ['receipt', 'unrelated', 0, 'unknown'], ['receipt', '', 78, 'unknown'], ['receipt plus', '', 0, 'unknown'],
    ['receipt', '', 0, 'completed'],
  ] as const) {
    const setup = prepare();
    const fixture: SetupChannel = async (_request, argv, output) => {
      assert.deepEqual(argv.slice(0, 4), ['/usr/bin/sudo', '-k', '-n', '--']);
      return { async end(line) {
        assert.equal(line, null);
        output('stdout', Buffer.from(transcript.startsWith('receipt') ? setup.receipt + transcript.slice(7) : transcript));
        output('stderr', Buffer.from(stderr));
      }, done: Promise.resolve(code), close() {} };
    };
    assert.equal(await approveNativeRootSetup({ setup, target, hostKey }, () => true, async () => ({ kind: 'no-password' }), fixture), take);
  }
  const request = { setup: prepare(), target, hostKey };
  let sends = 0;
  const mustNotOpen: SetupChannel = async () => { sends++; throw new Error('fixture'); };
  assert.equal(await approveNativeRootSetup(request, () => true, async () => null, mustNotOpen), 'declined');
  const rejected = Buffer.from('fixture\nnot-one-line');
  assert.equal(await approveNativeRootSetup(request, () => true, async () => ({ kind: 'password', bytes: rejected }), mustNotOpen), 'declined');
  assert(rejected.every(byte => byte === 0));
  let live = true;
  assert.equal(await approveNativeRootSetup(request, () => live, async () => { live = false; return { kind: 'no-password' }; }, mustNotOpen), 'declined');
  assert.equal(sends, 0);
  let closes = 0;
  assert.equal(await approveNativeRootSetup(request, () => true, async () => ({ kind: 'no-password' }), async () => ({
    end: async () => {}, done: new Promise(() => {}), close: () => { closes++; },
  }), 20), 'unknown');
  assert.equal(closes, 1);
});

test('unbranded plans and wrong login are refused, and a late channel cannot receive input', async () => {
  const request = { setup: prepare(), target, hostKey };
  const noPrompt = async () => { assert.fail('unexpected prompt'); };
  const noChannel: SetupChannel = async () => { assert.fail('unexpected channel'); };
  assert.equal(await approveNativeRootSetup({ ...request, setup: { ...request.setup } }, () => true, noPrompt, noChannel), 'declined');
  assert.equal(await approveNativeRootSetup({ ...request, target: { ...target, user: 'other' } }, () => true, noPrompt, noChannel), 'declined');
  let notifyClose!: () => void;
  const closed = new Promise<void>(resolve => { notifyClose = resolve; });
  let finishOpen!: () => void;
  const late = new Promise<void>(resolve => { finishOpen = resolve; });
  const fixture: SetupChannel = async (_request, _argv, _out, signal) => {
    await late;
    assert(signal.aborted);
    return { async end() { assert.fail('late input'); }, done: Promise.resolve(null), close: notifyClose };
  };
  const token = Buffer.from('non-secret-late-input-fixture');
  assert.equal(await approveNativeRootSetup(request, () => true, async () => ({ kind: 'password', bytes: token }), fixture, 20), 'unknown');
  assert(token.every(byte => byte === 0));
  finishOpen();
  await closed;
});
