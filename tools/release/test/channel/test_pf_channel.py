"""Unit tests of vm/files/pf-channel (in process, temp roots; no VM, no network, no real key).

Run: python3 -I test/channel/test_pf_channel.py   (exit 0 = all pass)
Envelopes here carry a dummy signature: pf-channel checks structure and cross-references only, never signatures.
"""
import base64
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

KIT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# No __pycache__ next to vm/files/pf-channel: provision.sh ships that directory to the VM.
sys.dont_write_bytecode = True
SCRIPT = os.path.join(KIT, 'vm', 'files', 'pf-channel')
loader = importlib.machinery.SourceFileLoader('pf_channel', SCRIPT)
spec = importlib.util.spec_from_loader('pf_channel', loader)
pfc = importlib.util.module_from_spec(spec)
loader.exec_module(pfc)

CH = 'test'
T0 = '2026-12-02T00:00:00Z'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def envelope(payload):
    raw = json.dumps(payload).encode()
    return (json.dumps({'key': 'test-0123456789abcdef', 'payload': base64.b64encode(raw).decode(),
                        'signature': base64.b64encode(b'\0' * 64).decode()}) + '\n').encode()


class Root:
    """A temp channel root plus helpers that build uploads the way stage.mjs does."""
    def __init__(self, tc):
        self.dir = tempfile.mkdtemp(prefix='pfc-test-')
        tc.addCleanup(shutil.rmtree, self.dir, True)
        pfc.ROOT = self.dir
        self.n = 0

    def run(self, version, files, channel=CH, remove=None):
        """files: {root-relative path: bytes}; remove: site paths the run deletes (PROMOTE.json remove). Writes
        incoming/<run>/ and returns the run name."""
        self.n += 1
        run = f'20261202T00000{self.n % 10}Z-t{self.n}'
        base = os.path.join(self.dir, 'incoming', run)
        items = []
        for rel, data in files.items():
            full = os.path.join(base, 'files', rel)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, 'wb') as f:
                f.write(data)
            items.append({'path': rel, 'sha256': sha(data), 'size': len(data)})
        os.makedirs(base, exist_ok=True)
        plan = {'schema': 1, 'run': run, 'channel': channel, 'version': version, 'items': items}
        if remove is not None:
            plan['remove'] = remove
        with open(os.path.join(base, 'PROMOTE.json'), 'w') as f:
            json.dump(plan, f)
        return run

    def mac(self, version, zip_bytes=None, channel=CH, index=True, dmg_bytes=None):
        """dmg_bytes: also a DMG beside the zip, named in the payload's `dmg` (owner 2026-12-03)."""
        zip_bytes = zip_bytes if zip_bytes is not None else f'zip {version}'.encode()
        name = f'Polyforge-{version}-arm64.zip'
        payload = {'schema': 2, 'kind': 'mac-app', 'channel': channel, 'version': version, 'published': T0,
                   'file': name, 'size': len(zip_bytes), 'sha256': sha(zip_bytes)}
        d = f'dl/channels/{channel}/mac'
        files = {f'{d}/{name}': zip_bytes}
        if dmg_bytes is not None:
            dmg = f'Polyforge-{version}-arm64.dmg'
            payload['dmg'] = {'file': dmg, 'size': len(dmg_bytes), 'sha256': sha(dmg_bytes)}
            files[f'{d}/{dmg}'] = dmg_bytes
        m = envelope(payload)
        files.update({f'{d}/manifest-{version}.json': m, f'{d}/manifest.json': m})
        if index:
            files[f'dl/channels/{channel}/index.json'] = envelope(
                {'schema': 2, 'kind': 'channel-index', 'channel': channel, 'version': version, 'published': T0})
        return files

    def bundle(self, version, comps, arch='amd64'):
        """comps: {name: bytes}. Blobs already published must still be passed (they are left out of the upload)."""
        components = [{'name': n, 'sha256': sha(b), 'size': len(b), 'expanded': len(b)} for n, b in comps.items()]
        m = envelope({'schema': 2, 'kind': 'bundle', 'channel': CH, 'version': version, 'published': T0,
                      'platform': f'linux/{arch}', 'requires': {'base': 1}, 'components': components})
        d = f'dl/channels/{CH}/bundle/{arch}'
        files = {f'{d}/manifest-{version}.json': m, f'{d}/manifest.json': m}
        for b in comps.values():
            rel = f'dl/channels/{CH}/blobs/sha256/{sha(b)}'
            if not os.path.exists(os.path.join(self.dir, rel)):
                files[rel] = b
        return files

    def path(self, rel):
        return os.path.join(self.dir, rel)

    def read(self, rel):
        with open(self.path(rel), 'rb') as f:
            return f.read()

    def ledger(self):
        try:
            with open(self.path('ledger.tsv'), 'rb') as f:
                return f.read()
        except FileNotFoundError:
            return b''

    def tree(self):
        out = {}
        for d, _dirs, files in os.walk(os.path.join(self.dir, 'dl')):
            for f in files:
                full = os.path.join(d, f)
                with open(full, 'rb') as fh:
                    out[os.path.relpath(full, self.dir)] = sha(fh.read())
        return out


def call(*argv, stdin=b''):
    """(exit code, stdout, stderr) of pf-channel main()."""
    out, err = io.StringIO(), io.StringIO()
    fake_stdin = mock.Mock()
    fake_stdin.buffer = io.BytesIO(stdin)
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.object(sys, 'stdin', fake_stdin):
        try:
            rc = pfc.main(list(argv))
        except SystemExit as e:
            rc = e.code
    return rc, out.getvalue(), err.getvalue()


def promote(root, run, version):
    rc, out, err = call('promote', run, '--confirm', version)
    assert rc == 0, (rc, out, err)
    return json.loads(out)


class Promote(unittest.TestCase):
    def setUp(self):
        self.r = Root(self)

    def test_happy_path_order_modes_ledger_and_resume(self):
        r = self.r
        files = {**r.mac('0.0.1-dev.1'), **r.bundle('0.0.1-dev.1', {'pf': b'pf1', 'web': b'web1'})}
        run = r.run('0.0.1-dev.1', files)
        rc, out, _ = call('promote', run, '--dry-run')
        self.assertEqual(rc, 0)
        self.assertFalse(os.path.exists(r.path('dl')), 'dry-run changes nothing')
        order = [a['path'] for a in json.loads(out)['actions']]
        kinds = [pfc.classify(x)[0] for x in order]
        self.assertEqual(kinds, ['blob', 'blob', 'manifest', 'pointer', 'artifact', 'manifest', 'pointer', 'index'],
                         'blobs → bundle (manifest-<v> → manifest.json) → mac (zip → manifest-<v> → pointer) → index')
        self.assertEqual(call('promote', run, '--confirm', '0.0.1-dev.2')[0], 1, '--confirm must be the version')
        report = promote(r, run, '0.0.1-dev.1')
        self.assertTrue(all(a['action'] in ('place', 'replace') for a in report['actions']))
        for rel, data in files.items():
            self.assertEqual(r.read(rel), data)
            self.assertEqual(stat.S_IMODE(os.stat(r.path(rel)).st_mode), 0o444, rel)
        rows = [l.split('\t') for l in r.ledger().decode().splitlines()]
        self.assertEqual(rows[0][0], '# path')
        self.assertEqual([x[0] for x in rows[1:]], order, 'ledger rows follow the rename order')
        self.assertEqual(rows[-1][2], 'channel-index')
        before = r.ledger()
        again = promote(r, run, '0.0.1-dev.1')
        self.assertTrue(all(a['action'] == 'skip' for a in again['actions']), 'a resumed promote skips identical bytes')
        self.assertEqual(r.ledger(), before)
        # Pointers are kept in pointers/ for revert.
        self.assertTrue(os.path.exists(r.path(f'pointers/{sha(files["dl/channels/test/mac/manifest.json"])}')))

    def test_native_tar_reference_and_prune(self):
        r = self.r
        base = 'dl/channels/rc/bundle/linux-arm64'

        def files(version):
            tar = version.encode()
            rel = f'{base}/{version}/polyforge-host-{version}-linux-arm64.tar'
            record = envelope(dict(schema=1, kind='native-host', channel='rc', version=version,
                                   published=T0, platform='linux/arm64', minClient='0.3.0-rc.5', sha256=sha(tar)))
            return rel, {rel: tar, f'{base}/manifest-{version}.json': record, f'{base}/manifest.json': record}

        version = '0.3.0-rc.5'
        rel, upload = files(version)
        for name, data in [(f'{base}/polyforge-host-{version}-linux-arm64.tar', upload[rel]),
                           (rel, b'other bytes')]:
            wrong = {path: body for path, body in upload.items() if path != rel}
            wrong[name] = data
            rc, _, err = call('promote', r.run(version, wrong, 'rc'), '--confirm', version)
            self.assertEqual(rc, 1, err)
            self.assertEqual(r.tree(), {})

        for n in range(5, 12):
            v = f'0.3.0-rc.{n}'
            _rel, upload = files(v)
            promote(r, r.run(v, upload, 'rc'), v)
        rc, out, err = call('prune', 'rc', '--dry-run')
        self.assertEqual(rc, 0, err)
        self.assertEqual(set(json.loads(out)['delete']), {
            path for n in (5, 6) for path in files(f'0.3.0-rc.{n}')[1] if not path.endswith('/manifest.json')
        })

    def test_refuses_overwrite_of_any_published_file(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        tree, ledger = r.tree(), r.ledger()
        # Same artifact name, other bytes (with a newer manifest pointing at it).
        evil = r.mac('0.0.1-dev.2')
        evil['dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip'] = b'other bytes'
        rc, _, err = call('promote', r.run('0.0.1-dev.2', evil), '--confirm', '0.0.1-dev.2')
        self.assertEqual(rc, 1, err)
        self.assertIn('refusing to overwrite', err)
        # Same manifest-<v>.json name with other bytes.
        again = r.mac('0.0.1-dev.1', zip_bytes=b'zip 0.0.1-dev.1')
        again['dl/channels/test/mac/manifest-0.0.1-dev.1.json'] = envelope(
            {'schema': 2, 'kind': 'mac-app', 'channel': CH, 'version': '0.0.1-dev.1', 'published': '2026-12-03T00:00:00Z',
             'file': 'Polyforge-0.0.1-dev.1-arm64.zip', 'size': 15, 'sha256': sha(b'zip 0.0.1-dev.1')})
        self.assertEqual(call('promote', r.run('0.0.1-dev.1', again), '--confirm', '0.0.1-dev.1')[0], 1)
        self.assertEqual((r.tree(), r.ledger()), (tree, ledger), 'a refused promote changes nothing')

    def test_pointer_rules(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.2', r.mac('0.0.1-dev.2')), '0.0.1-dev.2')
        older = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1'))
        rc, _, err = call('promote', older, '--confirm', '0.0.1-dev.1')
        self.assertEqual(rc, 1)
        self.assertIn('not newer', err)
        # Same version, other pointer bytes.
        same = r.mac('0.0.1-dev.2')
        same['dl/channels/test/index.json'] = envelope({'schema': 2, 'kind': 'channel-index', 'channel': CH,
                                                       'version': '0.0.1-dev.2', 'published': '2026-12-09T00:00:00Z'})
        self.assertEqual(call('promote', r.run('0.0.1-dev.2', same), '--confirm', '0.0.1-dev.2')[0], 1)
        # Pointer must be byte-identical to its manifest-<v>.json.
        bad = r.mac('0.0.1-dev.3')
        bad['dl/channels/test/mac/manifest.json'] = r.mac('0.0.1-dev.3', zip_bytes=b'x')['dl/channels/test/mac/manifest.json']
        rc, _, err = call('promote', r.run('0.0.1-dev.3', bad), '--confirm', '0.0.1-dev.3')
        self.assertEqual(rc, 1)
        self.assertIn('byte-identical', err)
        # A manifest whose kind does not fit its directory.
        wrong = r.mac('0.0.1-dev.4')
        wrong['dl/channels/test/android/manifest-0.0.1-dev.4.json'] = wrong.pop('dl/channels/test/mac/manifest-0.0.1-dev.4.json')
        self.assertEqual(call('promote', r.run('0.0.1-dev.4', wrong), '--confirm', '0.0.1-dev.4')[0], 1)

    def test_product_order_drives_pointer_index_and_retention(self):
        r = self.r
        versions = ['0.3.0-rc.3', '0.3.0-rc.3.1', '0.3.0-rc.4.dev.1', '0.3.0-rc.4.dev.2',
                    '0.3.0-rc.4.dev.10', '0.3.0-rc.4', '0.3.0']
        for version in versions[:-1]:
            promote(r, r.run(version, r.mac(version)), version)
        pointer = f'dl/channels/{CH}/mac/manifest.json'
        before = (r.read(pointer), r.ledger())
        stale = versions[-3]
        rc, _, err = call('promote', r.run(stale, r.mac(stale)), '--dry-run')
        self.assertEqual(rc, 1, err)
        self.assertIn('not newer', err)
        self.assertEqual((r.read(pointer), r.ledger()), before)
        index = f'dl/channels/{CH}/index.json'
        rc, _, err = call('promote', r.run(stale, {index: r.mac(stale)[index]}), '--dry-run')
        self.assertEqual(rc, 1, err)
        self.assertIn(f'{index}: live version', err)
        self.assertEqual((r.read(pointer), r.ledger()), before)
        promote(r, r.run(versions[-1], r.mac(versions[-1])), versions[-1])
        self.assertEqual(pfc.prune_plan(CH)['retained']['mac'], versions[-5:][::-1])

    def test_manifest_references_must_resolve(self):
        r = self.r
        files = r.mac('0.0.1-dev.1')
        del files['dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip']
        rc, _, err = call('promote', r.run('0.0.1-dev.1', files), '--confirm', '0.0.1-dev.1')
        self.assertEqual(rc, 1)
        self.assertIn('neither in this run nor published', err)
        files = r.bundle('0.0.1-dev.1', {'pf': b'pf1'})
        files = {k: v for k, v in files.items() if '/blobs/' not in k}
        self.assertEqual(call('promote', r.run('0.0.1-dev.1', files), '--confirm', '0.0.1-dev.1')[0], 1)
        # A later bundle may reuse a published blob without uploading it again.
        promote(r, r.run('0.0.1-dev.1', r.bundle('0.0.1-dev.1', {'pf': b'pf1', 'web': b'w1'})), '0.0.1-dev.1')
        files = r.bundle('0.0.1-dev.2', {'pf': b'pf1', 'web': b'w2'})
        self.assertEqual(sum('/blobs/' in k for k in files), 1)
        promote(r, r.run('0.0.1-dev.2', files), '0.0.1-dev.2')

    def test_upload_must_match_promote_json(self):
        r = self.r
        run = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1'))
        base = r.path(f'incoming/{run}/files')
        extra = os.path.join(base, 'dl/channels/test/mac/extra.zip')
        with open(extra, 'wb') as f:
            f.write(b'x')
        self.assertEqual(call('promote', run, '--dry-run')[0], 1, 'extra file')
        os.unlink(extra)
        os.symlink('/etc/passwd', extra)
        self.assertEqual(call('promote', run, '--dry-run')[0], 1, 'symlink')
        os.unlink(extra)
        zip_path = os.path.join(base, 'dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip')
        with open(zip_path, 'wb') as f:
            f.write(b'tampered')
        self.assertEqual(call('promote', run, '--dry-run')[0], 1, 'sha mismatch')

    def test_paths_channels_and_runs(self):
        r = self.r
        for ch in ('release', 'rc', 'dev', 'test'):
            self.assertEqual(pfc.classify(f'dl/channels/{ch}/mac/manifest.json')[1], ch)
        self.assertEqual(pfc.CHANNELS, ('release', 'rc', 'dev', 'test'))
        for rel in ['dl/channels/test/../x', 'dl/channels/test/mac/.hidden', 'dl/channels/prod/mac/a.zip',
                    'dl/channels/stable/mac/manifest.json', 'dl/keys/stable.pem', 'dl/keys/rc.pem',
                    'dl/keys/other.pem', 'ledger.tsv', 'dl/channels/test/bundle/amd64/x.zip', 'dl/channels/test/mac/sub/a.zip',
                    'dl/channels/test/blobs/sha256/' + 'a' * 64 + 'x', 'site/../etc', 'dl/speedtest/test-100m.bin']:
            with self.assertRaises(pfc.Refused, msg=rel):
                pfc.classify(rel)
        blob = r.run('0.0.1-dev.1', {'dl/channels/test/blobs/sha256/' + 'a' * 64: b'not that sha'})
        self.assertEqual(call('promote', blob, '--dry-run')[0], 1, 'blob name must be its sha256')
        cross = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1', channel='dev'), channel=CH)
        self.assertEqual(call('promote', cross, '--dry-run')[0], 1, 'files of another channel')
        for bad in ['../x', 'x', '20261202T000000Z-', '20261202T000000Z-UPPER']:
            self.assertEqual(call('promote', bad, '--dry-run')[0], 1, bad)
        self.assertEqual(call('promote')[0], 2)
        self.assertEqual(call('nope')[0], 2)

    def test_site_files_are_replaced_atomically_and_kept_for_revert(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', {**r.mac('0.0.1-dev.1'), 'site/install-mac.sh': b'v1'}), '0.0.1-dev.1')
        promote(r, r.run('0.0.1-dev.2', {**r.mac('0.0.1-dev.2'), 'site/install-mac.sh': b'v2'}), '0.0.1-dev.2')
        self.assertEqual(r.read('site/install-mac.sh'), b'v2')
        self.assertTrue(os.path.exists(r.path(f'pointers/{sha(b"v1")}')))

    def test_public_key_files_are_immutable(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', {**r.mac('0.0.1-dev.1'), 'dl/keys/dev.pem': b'PUBLIC KEY 1'}), '0.0.1-dev.1')
        self.assertEqual(stat.S_IMODE(os.stat(r.path('dl/keys/dev.pem')).st_mode), 0o444)
        self.assertEqual(json.loads(call('status', '--json')[1])['keys'], {'dl/keys/dev.pem': sha(b'PUBLIC KEY 1')})
        rc, _, err = call('promote', r.run('0.0.1-dev.2', {**r.mac('0.0.1-dev.2'), 'dl/keys/dev.pem': b'PUBLIC KEY 2'}), '--dry-run')
        self.assertEqual(rc, 1)
        self.assertIn('refusing to overwrite', err)
        for bad in ['dl/keys/test.pem', 'dl/keys/dev.pub', 'dl/keys/sub/dev.pem']:
            with self.assertRaises(pfc.Refused, msg=bad):
                pfc.classify(bad)

    def test_failure_after_changes_exits_4(self):
        r = self.r
        run = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1'))
        real = pfc.replace_mutable
        calls = []

        def flaky(rel, data):
            calls.append(rel)
            if rel.endswith('index.json'):
                raise OSError('disk full')
            return real(rel, data)
        with mock.patch.object(pfc, 'replace_mutable', flaky):
            rc, _, err = call('promote', run, '--confirm', '0.0.1-dev.1')
        self.assertEqual(rc, 4, err)
        self.assertIn('FAILED AFTER CHANGES', err)
        self.assertTrue(os.path.exists(r.path('dl/channels/test/mac/manifest.json')))
        promote(r, run, '0.0.1-dev.1')   # resuming completes it
        self.assertTrue(os.path.exists(r.path('dl/channels/test/index.json')))

    def test_lock(self):
        r = self.r
        run = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1'))
        with pfc.Lock():
            self.assertEqual(call('promote', run, '--confirm', '0.0.1-dev.1')[0], 75)
            self.assertIn('lock=held', call('status')[1])
        self.assertIn('lock=free', call('status')[1])

    def test_ledger_is_append_only_in_code_and_malformed_is_refused(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        first = r.ledger()
        promote(r, r.run('0.0.1-dev.2', r.mac('0.0.1-dev.2')), '0.0.1-dev.2')
        self.assertTrue(r.ledger().startswith(first))
        rc, out, _ = call('ledger')
        self.assertEqual(out.encode(), r.ledger())
        with open(r.path('ledger.tsv'), 'a') as f:
            f.write('broken line\n')
        self.assertEqual(call('promote', r.run('0.0.1-dev.3', r.mac('0.0.1-dev.3')), '--dry-run')[0], 1)


class Prune(unittest.TestCase):
    def setUp(self):
        self.r = Root(self)

    def publish(self, n, comps=None):
        v = f'0.0.1-dev.{n}'
        files = self.r.mac(v)
        files.update(self.r.bundle(v, comps or {'pf': b'pf-shared', 'web': f'web{n}'.encode()}))
        promote(self.r, self.r.run(v, files), v)

    def test_keeps_five_versions_and_their_blobs_deletes_the_rest(self):
        r = self.r
        for n in range(1, 7):
            self.publish(n)
        rc, out, _ = call('prune', CH, '--dry-run')
        plan = json.loads(out)
        self.assertEqual(plan['retained']['mac'], [f'0.0.1-dev.{n}' for n in range(6, 1, -1)])
        self.assertEqual(plan['delete'], [
            'dl/channels/test/bundle/amd64/manifest-0.0.1-dev.1.json',
            'dl/channels/test/mac/manifest-0.0.1-dev.1.json',
            'dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip',
            f'dl/channels/test/blobs/sha256/{sha(b"web1")}',
        ], 'manifests first, then artifacts, then blobs; the shared pf blob stays')
        self.assertEqual(call('prune', CH, '--confirm', 'f' * 64)[0], 1, 'wrong confirmation')
        self.assertTrue(os.path.exists(r.path('dl/channels/test/mac/manifest-0.0.1-dev.1.json')))
        rc, out, _ = call('prune', CH, '--confirm', plan['sha256'])
        self.assertEqual(rc, 0)
        for rel in plan['delete']:
            self.assertFalse(os.path.exists(r.path(rel)))
        self.assertTrue(os.path.exists(r.path(f'dl/channels/test/blobs/sha256/{sha(b"pf-shared")}')))
        pruned = [l.split('\t') for l in r.ledger().decode().splitlines() if l.endswith('\tprune')]
        self.assertEqual(len(pruned), 4)
        self.assertTrue(all(row[5] != '-' and row[4] != '-' for row in pruned), 'prune rows keep published, add pruned')
        self.assertEqual(json.loads(call('prune', CH, '--dry-run')[1])['delete'], [], 'idempotent')
        # A pruned name is never reused with other bytes.
        reuse = r.mac('0.0.1-dev.7')
        reuse['dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip'] = b'new bytes'
        rc, _, err = call('promote', r.run('0.0.1-dev.7', reuse), '--dry-run')
        self.assertEqual(rc, 1)
        self.assertIn('ledger records other bytes', err)

    def test_a_mac_dmg_is_kept_and_pruned_with_its_manifest(self):
        r = self.r
        for n in range(1, 7):
            v = f'0.0.1-dev.{n}'
            promote(r, r.run(v, r.mac(v, dmg_bytes=f'dmg {n}'.encode())), v)
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        self.assertEqual([p for p in plan['delete'] if '/mac/' in p], [
            'dl/channels/test/mac/manifest-0.0.1-dev.1.json',
            'dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.dmg',
            'dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip'])
        for n in range(2, 7):
            self.assertIn(f'dl/channels/test/mac/Polyforge-0.0.1-dev.{n}-arm64.dmg', plan['keep'])

    def test_current_and_previous_pointer_versions_are_kept(self):
        r = self.r
        for n in range(1, 8):
            self.publish(n)
        # Stop v7 and v6 by going back to v2 (still published): current = v2, previous = v7.
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.2', '--confirm', '0.0.1-dev.2')[0], 0)
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        self.assertEqual(plan['retained']['mac'], ['0.0.1-dev.7', '0.0.1-dev.6', '0.0.1-dev.5', '0.0.1-dev.4',
                                                   '0.0.1-dev.3', '0.0.1-dev.2'])
        self.assertEqual(plan['retained']['bundle/amd64'][-1], '0.0.1-dev.3')

    def test_installer_pins_keep_base_and_deps(self):
        r = self.r
        caddy = b'caddy image'
        base1 = b'base 1'
        files = {'dl/channels/test/deps/amd64/caddy-a.tar.zst': caddy, 'dl/channels/test/deps/amd64/orphan.tar.zst': b'o'}
        bm = envelope({'schema': 2, 'kind': 'base', 'channel': CH, 'version': '0.0.1-dev.1', 'published': T0,
                       'file': 'polyforge-base-0.0.1-dev.1-amd64.tar.zst', 'size': len(base1), 'sha256': sha(base1)})
        files.update({'dl/channels/test/base/amd64/polyforge-base-0.0.1-dev.1-amd64.tar.zst': base1,
                      'dl/channels/test/base/amd64/manifest-0.0.1-dev.1.json': bm, 'dl/channels/test/base/amd64/manifest.json': bm})
        inst = b'installer 1'
        im = envelope({'schema': 2, 'kind': 'installer', 'channel': CH, 'version': '0.0.1-dev.1', 'published': T0,
                       'file': 'inst-1.tar.gz', 'size': len(inst), 'sha256': sha(inst),
                       'base': {'file': 'polyforge-base-0.0.1-dev.1-amd64.tar.zst', 'size': len(base1), 'sha256': sha(base1)},
                       'caddy': {'file': 'caddy-a.tar.zst', 'size': len(caddy), 'sha256': sha(caddy)}})
        files.update({'dl/channels/test/installer/inst-1.tar.gz': inst, 'dl/channels/test/installer/manifest-0.0.1-dev.1.json': im,
                      'dl/channels/test/installer/manifest.json': im})
        promote(r, r.run('0.0.1-dev.1', files), '0.0.1-dev.1')
        # Six newer bases push base 1 out of the base series, but installer 1 (retained) still pins it.
        for n in range(2, 8):
            b = f'base {n}'.encode()
            m = envelope({'schema': 2, 'kind': 'base', 'channel': CH, 'version': f'0.0.1-dev.{n}', 'published': T0,
                          'file': f'polyforge-base-0.0.1-dev.{n}-amd64.tar.zst', 'size': len(b), 'sha256': sha(b)})
            d = 'dl/channels/test/base/amd64'
            promote(r, r.run(f'0.0.1-dev.{n}', {f'{d}/polyforge-base-0.0.1-dev.{n}-amd64.tar.zst': b,
                                                 f'{d}/manifest-0.0.1-dev.{n}.json': m, f'{d}/manifest.json': m}), f'0.0.1-dev.{n}')
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        self.assertIn('dl/channels/test/base/amd64/manifest-0.0.1-dev.1.json', plan['delete'])
        self.assertNotIn('dl/channels/test/base/amd64/polyforge-base-0.0.1-dev.1-amd64.tar.zst', plan['delete'])
        self.assertNotIn('dl/channels/test/deps/amd64/caddy-a.tar.zst', plan['delete'])
        self.assertIn('dl/channels/test/deps/amd64/orphan.tar.zst', plan['delete'])
        self.assertFalse(set(plan['delete']) & set(plan['keep']))

    def test_arm64_base_series_is_kept_like_amd64(self):
        """MACSPLIT (dev.31): the Mac's host image is the channel's base/arm64 series, kept by the amd64 rule: the newest
        five, the live pointer and the previous one; older manifests and their files go."""
        r = self.r
        d = 'dl/channels/test/base/arm64'
        for n in range(1, 8):
            v, b = f'0.0.1-dev.{n}', f'arm64 base {n}'.encode()
            name = f'polyforge-base-{v}-arm64.tar.zst'
            m = envelope({'schema': 2, 'kind': 'base', 'channel': CH, 'version': v, 'published': T0, 'platform': 'linux/arm64',
                          'level': 1, 'file': name, 'size': len(b), 'sha256': sha(b)})
            promote(r, r.run(v, {f'{d}/{name}': b, f'{d}/manifest-{v}.json': m, f'{d}/manifest.json': m}), v)
        self.assertEqual(pfc.classify(f'{d}/manifest.json')[:3], ('pointer', CH, 'base/arm64'))
        # Back to v2: live = v2, previous live = v7; v1 is the only one outside the rule.
        self.assertEqual(call('revert', CH, 'base/arm64', '--to-version', '0.0.1-dev.2', '--confirm', '0.0.1-dev.2')[0], 0)
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        self.assertEqual(plan['retained']['base/arm64'], [f'0.0.1-dev.{n}' for n in range(7, 1, -1)])
        self.assertEqual(plan['delete'], [f'{d}/manifest-0.0.1-dev.1.json', f'{d}/polyforge-base-0.0.1-dev.1-arm64.tar.zst'])

    def test_aihub_series_reference_their_deploy_package_and_are_kept_like_base(self):
        """polyforge#302: aihub/amd64 and aihub/arm64 carry a shared AIHub's image archive (its `file`) and its deploy
        package (`deploy.file`), both in the series directory; promote needs both, prune keeps both with the manifest
        by the base rule (the newest five, live and previous live) and deletes both with it."""
        r = self.r
        for arch in ('amd64', 'arm64'):
            d = f'dl/channels/test/aihub/{arch}'
            for n in range(1, 8):
                v = f'0.0.1-dev.{n}'
                image, kit = f'aihub image {arch} {n}'.encode(), f'deploy kit {n}'.encode()
                name, kit_name = f'polyforge-aihub-{v}-{arch}.tar.zst', f'polyforge-aihub-deploy-{v}.tar.gz'
                m = envelope({'schema': 2, 'kind': 'aihub', 'channel': CH, 'version': v, 'published': T0,
                              'platform': f'linux/{arch}', 'file': name, 'size': len(image), 'sha256': sha(image),
                              'deploy': {'file': kit_name, 'size': len(kit), 'sha256': sha(kit)}})
                promote(r, r.run(v, {f'{d}/{name}': image, f'{d}/{kit_name}': kit, f'{d}/manifest-{v}.json': m,
                                     f'{d}/manifest.json': m}), v)
            self.assertEqual(pfc.classify(f'{d}/manifest.json')[:3], ('pointer', CH, f'aihub/{arch}'))
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        for arch in ('amd64', 'arm64'):
            d = f'dl/channels/test/aihub/{arch}'
            self.assertEqual(plan['retained'][f'aihub/{arch}'], [f'0.0.1-dev.{n}' for n in range(7, 2, -1)])
            for n in (1, 2):
                v = f'0.0.1-dev.{n}'
                for rel in (f'{d}/manifest-{v}.json', f'{d}/polyforge-aihub-{v}-{arch}.tar.zst', f'{d}/polyforge-aihub-deploy-{v}.tar.gz'):
                    self.assertIn(rel, plan['delete'])
            self.assertIn(f'{d}/polyforge-aihub-deploy-0.0.1-dev.3.tar.gz', plan['keep'])
        self.assertFalse(set(plan['delete']) & set(plan['keep']))

    def test_aihub_manifest_without_its_deploy_package_is_refused(self):
        """A manifest naming a deploy package the run does not carry (and the channel never published) is refused, as is
        a deploy entry that is no object or names a manifest-like file."""
        r = self.r
        d, v = 'dl/channels/test/aihub/amd64', '0.0.1-dev.1'
        image, kit = b'aihub image', b'deploy kit'
        base = {'schema': 2, 'kind': 'aihub', 'channel': CH, 'version': v, 'published': T0, 'platform': 'linux/amd64',
                'file': 'polyforge-aihub-0.0.1-dev.1-amd64.tar.zst', 'size': len(image), 'sha256': sha(image)}
        for deploy in ({'file': 'polyforge-aihub-deploy-0.0.1-dev.1.tar.gz', 'size': len(kit), 'sha256': sha(kit)},
                       'polyforge-aihub-deploy-0.0.1-dev.1.tar.gz',
                       {'file': 'manifest-x.tar.gz', 'size': len(kit), 'sha256': sha(kit)}, None):
            m = envelope({**base, 'deploy': deploy} if deploy is not None else base)
            run = r.run(v, {f'{d}/{base["file"]}': image, f'{d}/manifest-{v}.json': m, f'{d}/manifest.json': m})
            rc, _out, err = call('promote', run, '--confirm', v)
            self.assertEqual(rc, pfc.EXIT_REFUSED, (deploy, err))
            self.assertIn('deploy', err, deploy)


class Revert(unittest.TestCase):
    def setUp(self):
        self.r = Root(self)

    def test_snapshot_revert_restores_and_removes_pointers(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        rc, snap, _ = call('status', '--json')
        snap_b = snap.encode()
        before = {k: v for k, v in r.tree().items() if pfc.mutable(pfc.classify(k)[0])}
        files = {**r.mac('0.0.1-dev.2'), **r.bundle('0.0.1-dev.2', {'pf': b'p'})}
        promote(r, r.run('0.0.1-dev.2', files), '0.0.1-dev.2')
        self.assertEqual(call('revert', CH, '--snapshot', '-', '--confirm', 'a' * 64, stdin=snap_b)[0], 1)
        rc, out, err = call('revert', CH, '--snapshot', '-', '--confirm', sha(snap_b), stdin=snap_b)
        self.assertEqual(rc, 0, err)
        after = {k: v for k, v in r.tree().items() if pfc.mutable(pfc.classify(k)[0])}
        self.assertEqual(after, before, 'mac and index back to v1; the new bundle pointer removed')
        self.assertTrue(os.path.exists(r.path('dl/channels/test/mac/manifest-0.0.1-dev.2.json')), 'immutables stay')
        self.assertEqual(call('revert', CH, '--snapshot', '-', '--confirm', sha(b'x'), stdin=b'x')[0], 1)

    def test_snapshot_revert_only_touches_site_files_pf_channel_wrote(self):
        r = self.r
        os.makedirs(r.path('site'))
        with open(r.path('site/index.html'), 'wb') as f:
            f.write(b'placeholder (provisioned, not pf-channel)')
        promote(r, r.run('0.0.1-dev.1', {**r.mac('0.0.1-dev.1'), 'site/install-mac.sh': b'v1'}), '0.0.1-dev.1')
        snap = call('status', '--json')[1].encode()
        promote(r, r.run('0.0.1-dev.2', {**r.mac('0.0.1-dev.2'), 'site/install-mac.sh': b'v2', 'site/verify/index.html': b'new'}), '0.0.1-dev.2')
        # A root without the placeholder (the mirror): the unmanaged page in the snapshot is ignored, not an error.
        os.unlink(r.path('site/index.html'))
        rc, _, err = call('revert', CH, '--snapshot', '-', '--confirm', sha(snap), stdin=snap)
        self.assertEqual(rc, 0, err)
        self.assertEqual(r.read('site/install-mac.sh'), b'v1')
        self.assertFalse(os.path.exists(r.path('site/verify/index.html')), 'a site file added after the snapshot goes')
        self.assertFalse(os.path.exists(r.path('site/index.html')), 'the unmanaged placeholder is not recreated')

    def test_version_revert_and_pruned_targets(self):
        r = self.r
        for n in range(1, 7):
            promote(r, r.run(f'0.0.1-dev.{n}', r.mac(f'0.0.1-dev.{n}')), f'0.0.1-dev.{n}')
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.5', '--confirm', '0.0.1-dev.4')[0], 1)
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.5', '--confirm', '0.0.1-dev.5')[0], 0)
        self.assertEqual(r.read('dl/channels/test/mac/manifest.json'), r.read('dl/channels/test/mac/manifest-0.0.1-dev.5.json'))
        plan = json.loads(call('prune', CH, '--dry-run')[1])
        call('prune', CH, '--confirm', plan['sha256'])
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.1', '--confirm', '0.0.1-dev.1')[0], 1,
                         'a pruned version cannot be restored')
        # After a revert a newer version publishes normally.
        promote(r, r.run('0.0.1-dev.7', r.mac('0.0.1-dev.7')), '0.0.1-dev.7')


class StatusAndPurge(unittest.TestCase):
    def setUp(self):
        self.r = Root(self)

    def test_status_json_and_verify(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        os.makedirs(r.path('dl/channels/test/mac'), exist_ok=True)
        with open(r.path('dl/channels/test/mac/.manifest.json.1.tmp'), 'w') as f:
            f.write('crash leftover')
        st = json.loads(call('status', '--json')[1])
        ch = st['channels']['test']
        self.assertEqual(ch['pointers']['dl/channels/test/mac/manifest.json']['version'], '0.0.1-dev.1')
        self.assertIn('dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip', ch['files'])
        self.assertEqual(ch['unknown'], ['dl/channels/test/mac/.manifest.json.1.tmp'])
        zip_rel = 'dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.zip'
        os.chmod(r.path(zip_rel), 0o644)
        with open(r.path(zip_rel), 'wb') as f:
            f.write(b'swapped')
        self.assertNotIn('mismatch', json.loads(call('status', '--json')[1])['channels']['test']['files'][zip_rel])
        self.assertIn('mismatch', json.loads(call('status', '--json', '--verify')[1])['channels']['test']['files'][zip_rel])
        self.assertEqual(json.loads(call('prune', CH, '--dry-run')[1])['delete'], [], 'unknown leftovers are never pruned')
        self.assertEqual(call('status', '--bogus')[0], 2)

    def test_status_reports_free_bytes(self):
        """publish-vm's room check (dev.31): status --json gives the bytes left to the publishing account (f_bavail x
        f_frsize) beside disk_used_pct."""
        fake = os.statvfs_result((4096, 4096, 1000, 500, 250, 0, 0, 0, 0, 255))
        with mock.patch.object(pfc.os, 'statvfs', return_value=fake):
            st = json.loads(call('status', '--json')[1])
        self.assertEqual((st['disk_free_bytes'], st['disk_used_pct']), (250 * 4096, 75))

    def test_status_reports_helpers_and_the_daily_selfcheck(self):
        """B7 (dev.31): status --json names the three tools next to pf-channel (the self-check among them) and the last
        daily self-check (PF_VM_CHECK_STATE): {time, ok, failed}; none before the first; an unreadable one says so."""
        state = os.path.join(self.r.dir, 'last.json')
        with mock.patch.dict(os.environ, {'PF_VM_CHECK_STATE': state}):
            st = json.loads(call('status', '--json')[1])
            self.assertEqual(sorted(st['helpers']), ['pf-channel', 'pf-channel-ssh', 'pf-vm-selfcheck'])
            self.assertIsNone(st['selfcheck'])
            with open(state, 'w') as f:
                json.dump({'schema': 1, 'time': '2026-12-05T02:31:00Z', 'ok': False, 'checks': [
                    {'name': 'disk', 'level': 'PASS', 'detail': ''}, {'name': 'site a.example', 'level': 'FAIL', 'detail': 'x'},
                    {'name': 'incoming', 'level': 'WARN', 'detail': ''}]}, f)
            self.assertEqual(json.loads(call('status', '--json')[1])['selfcheck'],
                             {'time': '2026-12-05T02:31:00Z', 'ok': False, 'failed': ['site a.example']})
            with open(state, 'w') as f:
                f.write('{not json')
            self.assertIn('error', json.loads(call('status', '--json')[1])['selfcheck'])
        self.assertIn('pf_vm_selfcheck_sha256=', call('status')[1])

    def test_purge_test_only_and_ledger_kept(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', {**r.mac('0.0.1-dev.1'), **r.bundle('0.0.1-dev.1', {'pf': b'p'})}), '0.0.1-dev.1')
        dev = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1', channel='dev'), channel='dev')
        promote(r, dev, '0.0.1-dev.1')
        rows = r.ledger()
        self.assertEqual(call('purge-test', '--confirm', 'dev')[0], 1)
        rc, out, err = call('purge-test', '--confirm', 'test')
        self.assertEqual(rc, 0, err)
        self.assertFalse(os.path.exists(r.path('dl/channels/test')))
        self.assertTrue(os.path.exists(r.path('dl/channels/dev/mac/manifest.json')), 'other channels untouched')
        self.assertTrue(r.ledger().startswith(rows))
        purged = [l for l in r.ledger().decode().splitlines() if l.endswith('\tpurge-test')]
        self.assertEqual(len(purged), len(json.loads(out)['deleted']))
        self.assertEqual(call('purge-test', '--confirm', 'test')[0], 0, 'idempotent')
        kept = [n for n in os.listdir(r.path('pointers'))]
        self.assertTrue(kept, 'the dev pointers stay in pointers/')
        for n in kept:
            self.assertIn(b'"channel": "dev"', base64.b64decode(json.loads(r.read(f'pointers/{n}'))['payload']),
                          'no test pointer content is left in pointers/')

    def test_drop_incoming(self):
        r = self.r
        run = r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1'))
        self.assertEqual(call('drop-incoming', '../etc')[0], 1)
        self.assertEqual(call('drop-incoming', run)[0], 0)
        self.assertFalse(os.path.exists(r.path(f'incoming/{run}')))


class SiteRemove(unittest.TestCase):
    """A page build that no longer writes a site file removes it (b8, dev.31): PROMOTE.json `remove` names site paths;
    promote deletes only files pf-channel published and still serves with those bytes, keeps their content in
    pointers/ (revert --snapshot brings them back) and writes one ledger row each; anything else is refused."""
    def setUp(self):
        self.r = Root(self)
        os.makedirs(self.r.path('site'))
        with open(self.r.path('site/placeholder.html'), 'wb') as f:
            f.write(b'provisioned')
        promote(self.r, self.r.run('0.0.1-dev.1', {**self.r.mac('0.0.1-dev.1'), 'site/index.html': b'v1', 'site/old/gone.html': b'old'}), '0.0.1-dev.1')

    def test_promote_removes_a_published_site_file_and_revert_restores_it(self):
        r = self.r
        snap = call('status', '--json')[1]
        run = r.run('0.0.1-dev.2', {**r.mac('0.0.1-dev.2'), 'site/index.html': b'v2'}, remove=['site/old/gone.html'])
        dry = json.loads(call('promote', run, '--dry-run')[1])
        self.assertEqual(dry['actions'][-1], {'action': 'remove', 'path': 'site/old/gone.html', 'sha256': sha(b'old')}, 'last, after the site writes')
        self.assertTrue(os.path.exists(r.path('site/old/gone.html')), 'a dry run deletes nothing')
        promote(r, run, '0.0.1-dev.2')
        self.assertFalse(os.path.exists(r.path('site/old/gone.html')))
        self.assertEqual(r.read('site/index.html'), b'v2')
        self.assertEqual(r.read('site/placeholder.html'), b'provisioned')
        row = [l.split('\t') for l in r.ledger().decode().splitlines() if l.startswith('site/old/gone.html\t')][-1]
        self.assertEqual((row[1], row[2], row[4], row[6]), (sha(b'old'), 'site', '-', run))
        self.assertNotEqual(row[5], '-', 'the row says when it went')
        self.assertTrue(os.path.exists(r.path(f'pointers/{sha(b"old")}')))
        rc, _out, err = call('revert', CH, '--snapshot', '-', '--confirm', sha(snap.encode()), stdin=snap.encode())
        self.assertEqual(rc, 0, err)
        self.assertEqual(r.read('site/old/gone.html'), b'old')

    def test_a_site_only_run_may_only_remove(self):
        r = self.r
        run = r.run('0.0.1-dev.1', {}, remove=['site/old/gone.html'])
        self.assertEqual(promote(r, run, '0.0.1-dev.1')['actions'], [{'action': 'remove', 'path': 'site/old/gone.html', 'sha256': sha(b'old')}])
        self.assertFalse(os.path.exists(r.path('site/old/gone.html')))

    def test_refusals_change_nothing(self):
        r = self.r
        before, ledger = {n: r.read(f'site/{n}') for n in ('index.html', 'old/gone.html', 'placeholder.html')}, r.ledger()
        cases = {
            'the provisioned placeholder (not in the ledger)': ['site/placeholder.html'],
            'a file that is not there': ['site/nothing.html'],
            'not a site path': ['dl/channels/test/mac/manifest.json'],
            'a path out of site/': ['site/../ledger.tsv'],
            'the same path twice': ['site/old/gone.html', 'site/old/gone.html'],
            'a path the run also writes': ['site/index.html'],
        }
        for why, remove in cases.items():
            run = r.run('0.0.1-dev.2', {**r.mac('0.0.1-dev.2'), 'site/index.html': b'v2'}, remove=remove)
            self.assertEqual(call('promote', run, '--dry-run')[0], 1, why)
            self.assertEqual(call('drop-incoming', run)[0], 0)
        os.chmod(r.path('site/old/gone.html'), 0o644)
        with open(r.path('site/old/gone.html'), 'wb') as f:
            f.write(b'changed by hand')
        run = r.run('0.0.1-dev.2', {}, remove=['site/old/gone.html'])
        self.assertEqual(call('promote', run, '--dry-run')[0], 1, 'bytes that are not the ledger\'s last are not pf-channel\'s')
        self.assertEqual({n: r.read(f'site/{n}') for n in ('index.html', 'placeholder.html')},
                         {n: before[n] for n in ('index.html', 'placeholder.html')})
        self.assertEqual(r.ledger(), ledger)
        bad = r.run('0.0.1-dev.2', {})
        self.assertEqual(call('promote', bad, '--dry-run')[0], 1, 'no item and nothing to remove')


def single(channel, series, kind, version, data, name, **extra):
    """Files of a single-file series release (artifact, manifest-<v>.json, live pointer)."""
    m = envelope({'schema': 2, 'kind': kind, 'channel': channel, 'version': version, 'published': T0,
                  'file': name, 'size': len(data), 'sha256': sha(data), **extra})
    d = f'dl/channels/{channel}/{series}'
    return {f'{d}/{name}': data, f'{d}/manifest-{version}.json': m, f'{d}/manifest.json': m}


class Aliases(unittest.TestCase):
    """Stable "latest" URLs (owner 2026-12-03): latest/<channel>/<series> holds the file name the live pointer names."""
    def setUp(self):
        self.r = Root(self)

    def alias(self, series, channel=CH):
        try:
            return self.r.read(f'latest/{channel}/{series}').decode()
        except FileNotFoundError:
            return None

    def test_promote_writes_aliases_for_single_file_series_only(self):
        r = self.r
        files = {**r.mac('0.0.1-dev.1'), **r.bundle('0.0.1-dev.1', {'pf': b'pf1'})}
        run = r.run('0.0.1-dev.1', files)
        self.assertEqual(call('promote', run, '--dry-run')[0], 0)
        self.assertFalse(os.path.exists(r.path('latest')), 'dry-run writes no alias')
        report = promote(r, run, '0.0.1-dev.1')
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.1-arm64.zip', 'bare file name, no newline')
        self.assertEqual(stat.S_IMODE(os.stat(r.path('latest/test/mac')).st_mode), 0o444)
        self.assertIsNone(self.alias('bundle/amd64'), 'bundles are manifests of blobs: no single file to point at')
        self.assertEqual(report['aliases'], [{'alias': 'latest/test/mac', 'target': 'Polyforge-0.0.1-dev.1-arm64.zip'}])
        st = json.loads(call('status', '--json')[1])
        self.assertEqual(st['aliases'], {'latest/test/mac': 'Polyforge-0.0.1-dev.1-arm64.zip'})
        self.assertEqual(promote(r, run, '0.0.1-dev.1')['aliases'], [], 'a resumed promote changes no alias')

    def test_mac_dmg_alias_follows_the_live_mac_pointer(self):
        r = self.r
        report = promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1', dmg_bytes=b'dmg 1')), '0.0.1-dev.1')
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.1-arm64.zip')
        self.assertEqual(self.alias('mac.dmg'), 'Polyforge-0.0.1-dev.1-arm64.dmg')
        self.assertEqual(stat.S_IMODE(os.stat(r.path('latest/test/mac.dmg')).st_mode), 0o444)
        self.assertIn({'alias': 'latest/test/mac.dmg', 'target': 'Polyforge-0.0.1-dev.1-arm64.dmg'}, report['aliases'])
        self.assertEqual(json.loads(call('status', '--json')[1])['aliases'], {
            'latest/test/mac': 'Polyforge-0.0.1-dev.1-arm64.zip', 'latest/test/mac.dmg': 'Polyforge-0.0.1-dev.1-arm64.dmg'})
        # A release without a DMG (an older shape): no DMG alias rather than one pointing at the previous release.
        promote(r, r.run('0.0.1-dev.2', r.mac('0.0.1-dev.2')), '0.0.1-dev.2')
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.2-arm64.zip')
        self.assertIsNone(self.alias('mac.dmg'))
        # Reverting to the release with a DMG brings its alias back.
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.1', '--confirm', '0.0.1-dev.1')[0], 0)
        self.assertEqual(self.alias('mac.dmg'), 'Polyforge-0.0.1-dev.1-arm64.dmg')

    def test_mac_dmg_must_be_uploaded_and_well_formed(self):
        r = self.r
        files = r.mac('0.0.1-dev.1', dmg_bytes=b'dmg 1')
        del files['dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.dmg']
        rc, _, err = call('promote', r.run('0.0.1-dev.1', files), '--dry-run')
        self.assertEqual(rc, 1)
        self.assertIn('references dl/channels/test/mac/Polyforge-0.0.1-dev.1-arm64.dmg', err)
        for bad, why in ((None, 'not an object'), ('x.dmg', 'not an object'), ({'file': 'x.zip', 'size': 1, 'sha256': 'a' * 64}, 'dmg file name'),
                         ({'file': 'manifest.dmg', 'size': 1, 'sha256': 'a' * 64}, 'dmg file name'), ({'file': 'x.dmg', 'size': 1, 'sha256': 'A' * 64}, 'dmg sha256/size')):
            with self.assertRaises(pfc.Refused) as caught:
                pfc.refs_of(CH, 'mac', {'file': 'x.zip', 'size': 1, 'sha256': 'a' * 64, 'dmg': bad}, 'manifest')
            self.assertIn(why, str(caught.exception))

    def test_new_version_replaces_the_alias_by_rename(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        # rehearse.sh works on a hard-linked copy of the mirror: an alias must never be rewritten in place.
        os.link(r.path('latest/test/mac'), r.path('mac-alias-hardlink'))
        promote(r, r.run('0.0.1-dev.2', r.mac('0.0.1-dev.2')), '0.0.1-dev.2')
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.2-arm64.zip')
        self.assertEqual(r.read('mac-alias-hardlink'), b'Polyforge-0.0.1-dev.1-arm64.zip')
        self.assertEqual([n for n in os.listdir(r.path('latest/test')) if n.startswith('.')], [], 'no temp file left')

    def test_every_single_file_series_and_channel(self):
        r = self.r
        base, inst, apk = b'base 1', b'installer 1', b'apk 1'
        files = {**single(CH, 'base/amd64', 'base', '0.0.1-dev.1', base, 'polyforge-base-0.0.1-dev.1-amd64.tar.zst'),
                 **single(CH, 'installer', 'installer', '0.0.1-dev.1', inst, 'inst-1.tar.gz'),
                 **single(CH, 'android', 'android-apk', '0.0.1-dev.1', apk, 'polyforge-android-0.0.1-dev.1+1-arm64.apk'),
                 **r.mac('0.0.1-dev.1')}
        promote(r, r.run('0.0.1-dev.1', files), '0.0.1-dev.1')
        dev = r.run('0.0.2-dev.1', r.mac('0.0.2-dev.1', channel='dev'), channel='dev')
        promote(r, dev, '0.0.2-dev.1')
        self.assertEqual(json.loads(call('status', '--json')[1])['aliases'], {
            'latest/dev/mac': 'Polyforge-0.0.2-dev.1-arm64.zip',
            'latest/test/android': 'polyforge-android-0.0.1-dev.1+1-arm64.apk',
            'latest/test/base/amd64': 'polyforge-base-0.0.1-dev.1-amd64.tar.zst',
            'latest/test/installer': 'inst-1.tar.gz',
            'latest/test/mac': 'Polyforge-0.0.1-dev.1-arm64.zip'})

    def test_reverts_move_the_alias_too(self):
        r = self.r
        empty = call('status', '--json')[1].encode()
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        snap = call('status', '--json')[1].encode()
        promote(r, r.run('0.0.1-dev.2', r.mac('0.0.1-dev.2')), '0.0.1-dev.2')
        rc, out, err = call('revert', CH, '--snapshot', '-', '--confirm', sha(snap), stdin=snap)
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.1-arm64.zip')
        self.assertEqual(json.loads(out)['aliases'], [{'alias': 'latest/test/mac', 'target': 'Polyforge-0.0.1-dev.1-arm64.zip'}])
        self.assertEqual(call('revert', CH, 'mac', '--to-version', '0.0.1-dev.2', '--confirm', '0.0.1-dev.2')[0], 0)
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.2-arm64.zip')
        # Back to before the first release: no live pointer → no alias (Caddy answers 404).
        rc, _, err = call('revert', CH, '--snapshot', '-', '--confirm', sha(empty), stdin=empty)
        self.assertEqual(rc, 0, err)
        self.assertFalse(os.path.exists(r.path('dl/channels/test/mac/manifest.json')))
        self.assertIsNone(self.alias('mac'))

    def test_refresh_aliases_rebuilds_from_the_live_pointers(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        os.unlink(r.path('latest/test/mac'))
        os.makedirs(r.path('latest/test'), exist_ok=True)
        with open(r.path('latest/test/installer'), 'w') as f:
            f.write('stale.tar.gz')   # no installer pointer: a stale alias goes
        rc, out, err = call('refresh-aliases')
        self.assertEqual(rc, 0, err)
        self.assertEqual(sorted(json.loads(out)['changed'], key=lambda c: c['alias']), [
            {'alias': 'latest/test/installer', 'target': None},
            {'alias': 'latest/test/mac', 'target': 'Polyforge-0.0.1-dev.1-arm64.zip'}])
        self.assertEqual(json.loads(out)['aliases'], {'latest/test/mac': 'Polyforge-0.0.1-dev.1-arm64.zip'})
        self.assertIsNone(self.alias('installer'))
        rc, out, _ = call('refresh-aliases')
        self.assertEqual((rc, json.loads(out)['changed']), (0, []), 'idempotent')
        self.assertEqual(call('refresh-aliases', 'dev')[0], 2, 'no arguments')
        with pfc.Lock():
            self.assertEqual(call('refresh-aliases')[0], 75, 'one writer at a time')

    def test_alias_only_names_a_file_the_ledger_has_with_the_pointer_sha256(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        # A live pointer written behind pf-channel's back, naming a file that is on disk but not in the ledger.
        evil = b'not published'
        d = 'dl/channels/test/mac'
        with open(r.path(f'{d}/evil.zip'), 'wb') as f:
            f.write(evil)
        forged = single(CH, 'mac', 'mac-app', '0.0.1-dev.9', evil, 'evil.zip')
        for rel in (f'{d}/manifest-0.0.1-dev.9.json', f'{d}/manifest.json'):
            if os.path.exists(r.path(rel)):
                os.chmod(r.path(rel), 0o644)
            with open(r.path(rel), 'wb') as f:
                f.write(forged[rel])
        rc, _, err = call('refresh-aliases')
        self.assertEqual(rc, 4, err)
        self.assertIn('latest/test/mac', err)
        self.assertIn('ledger', err)
        self.assertIsNone(self.alias('mac'), 'no alias rather than one to an unpublished file')
        # A pointer whose file has other bytes than the ledger records (same name, size differs) is refused too.
        good = r.mac('0.0.1-dev.1')
        for rel in (f'{d}/manifest.json',):
            os.chmod(r.path(rel), 0o644)
            with open(r.path(rel), 'wb') as f:
                f.write(good[rel])
        zip_rel = f'{d}/Polyforge-0.0.1-dev.1-arm64.zip'
        os.chmod(r.path(zip_rel), 0o644)
        with open(r.path(zip_rel), 'wb') as f:
            f.write(b'swapped, longer bytes')
        self.assertEqual(call('refresh-aliases')[0], 1, 'nothing to change (alias already absent), still refused')
        self.assertIsNone(self.alias('mac'))
        with open(r.path(zip_rel), 'wb') as f:
            f.write(good[zip_rel])
        self.assertEqual(call('refresh-aliases')[0], 0)
        self.assertEqual(self.alias('mac'), 'Polyforge-0.0.1-dev.1-arm64.zip')

    def test_purge_test_drops_its_aliases(self):
        r = self.r
        promote(r, r.run('0.0.1-dev.1', r.mac('0.0.1-dev.1')), '0.0.1-dev.1')
        promote(r, r.run('0.0.2-dev.1', r.mac('0.0.2-dev.1', channel='dev'), channel='dev'), '0.0.2-dev.1')
        self.assertEqual(call('purge-test', '--confirm', 'test')[0], 0)
        self.assertIsNone(self.alias('mac'))
        self.assertEqual(self.alias('mac', 'dev'), 'Polyforge-0.0.2-dev.1-arm64.zip')


class Versions(unittest.TestCase):
    def test_product_order_matches_shared_payload_vectors_on_vm_domain(self):
        with open(os.path.join(KIT, '..', '..', 'conformance', 'tables', 'release-versions.json')) as f:
            vectors = json.load(f)
        order = []
        for version, tag in vectors['ordered']:
            with self.assertRaises(pfc.Refused, msg=tag):
                pfc.version_key(tag)
            if '.dev.' in version and '-' not in version:
                with self.assertRaises(pfc.Refused, msg=version):
                    pfc.version_key(version)
            else:
                order.append(version)
        for i, left in enumerate(order):
            for j, right in enumerate(order):
                self.assertEqual(pfc.version_cmp(left, right), (i > j) - (i < j), (left, right))

    def test_copied_helper_runs_without_checkout_or_node(self):
        with tempfile.TemporaryDirectory(prefix='pfc-standalone-') as isolated:
            helper = shutil.copy2(SCRIPT, isolated)
            root = os.path.join(isolated, 'mirror')
            series = os.path.join(root, 'dl', 'channels', CH, 'mac')
            os.makedirs(series)
            versions = ['0.3.0-rc.3', '0.3.0-rc.3.1', '0.3.0-rc.4.dev.1',
                        '0.3.0-rc.4.dev.2', '0.3.0-rc.4.dev.10', '0.3.0-rc.4']
            for version in versions:
                with open(os.path.join(series, f'manifest-{version}.json'), 'wb') as f:
                    f.write(envelope({'schema': 2, 'kind': 'mac-app', 'channel': CH, 'version': version,
                                      'published': T0, 'file': 'fixture.zip', 'size': 1, 'sha256': 'a' * 64}))
            run = subprocess.run([sys.executable, '-I', helper, 'prune', CH, '--dry-run'], cwd=isolated,
                                 env={'PF_CHANNEL_ROOT': root, 'PATH': ''}, capture_output=True, text=True, timeout=10)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(json.loads(run.stdout)['retained']['mac'], versions[-5:][::-1])

    def test_compatibility_keys_still_sort_together(self):
        order = ['0.3.0-alpha', '0.3.0-rc.3.1', '0.3.0-rc.4.dev.2', '0.3.0-rc.4',
                 '0.3.0-rc.4.alpha', '0.3.0-rc.4.dev.0', '0.3.0-rc.4.dev.01', '0.3.0-rc.5', '0.3.0']
        self.assertEqual(sorted(reversed(order), key=pfc.version_key), order)
        edge = '0.3.0-rc.4.dev.'
        edge += '9' * (128 - len(edge))
        self.assertLess(pfc.version_cmp(edge, '0.3.0-rc.4'), 0)
        self.assertGreater(pfc.version_cmp(edge + '9', '0.3.0-rc.4'), 0)
        for historical in ('0.3.0-rc.04.dev.2', '0.3.0-rc.4.dev.2\n', '0.3.0-rc.3.1.dev.2'):
            anchor = historical.split('.dev.')[0]
            self.assertGreater(pfc.version_cmp(historical, anchor), 0, historical)

    def test_semver_precedence(self):
        cmp = pfc.version_cmp
        self.assertEqual(cmp('0.3.0-dev.10', '0.3.0-dev.9'), 1)
        self.assertEqual(cmp('0.3.0', '0.3.0-dev.99'), 1)
        self.assertEqual(cmp('0.3.1-dev.1', '0.3.0'), 1)
        self.assertEqual(cmp('0.3.0-dev.2', '0.3.0-dev.2'), 0)
        self.assertEqual(cmp('0.3.0-alpha', '0.3.0-dev.1'), -1)
        with self.assertRaises(pfc.Refused):
            pfc.version_key('v0.3.0')


if __name__ == '__main__':
    unittest.main(verbosity=1)
