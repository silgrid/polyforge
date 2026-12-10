"""Stable "latest" URLs end to end with the real Caddyfile (vm/files/Caddyfile.tmpl + dl-block.caddy, rendered as
remote-provision.sh does) and a real Caddy, against a temp channel root written by the real pf-channel.

Run inside a network namespace (it listens on 127.0.0.1:18480):
  unshare -n sh -c 'ip link set lo up && exec "$@"' netns python3 -I test/channel/test_latest_caddy.py
Needs `caddy` on PATH (the VM runs Caddy from its apt repo; the {file.*} placeholder needs Caddy >= 2.8).
Exit 0 = all pass.
"""
import http.client
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import test_pf_channel as t  # noqa: E402  (loads vm/files/pf-channel as t.pfc)

KIT = t.KIT
PORT = 18480
DL, SITE = 'dl.example.test', 'site.example.test'


def render(root, logs):
    """The VM's /etc/caddy/Caddyfile (remote-provision.sh: sed on dl-block, awk into the template), then made local:
    plain HTTP on PORT, ROOT instead of /srv/polyforge, LOGS instead of /var/log/caddy, no admin endpoint."""
    files = os.path.join(KIT, 'vm', 'files')
    with open(os.path.join(files, 'dl-block.caddy')) as f:
        block = f.read().replace('__DL_HOST__', DL).replace('__SITE_HOST__', SITE)
    with open(os.path.join(files, 'Caddyfile.tmpl')) as f:
        tmpl = f.read()
    lines = []
    for line in tmpl.splitlines(keepends=True):
        if '__DL_BLOCK__' in line:
            lines.append(block if block.endswith('\n') else block + '\n')
        else:
            lines.append(line.replace('__SITE_HOST__', SITE))
    vm = ''.join(lines)
    local = vm.replace('/srv/polyforge', root).replace('/var/log/caddy', logs)
    local = re.sub(r'^\{\n', '{\n\tadmin off\n\tauto_https off\n\thttp_port %d\n' % PORT, local, count=1, flags=re.M)
    for host in (DL, SITE):
        local = re.sub(r'^%s \{$' % re.escape(host), 'http://%s:%d {' % (host, PORT), local, flags=re.M)
    local = re.sub(r'^http:// \{$', 'http://:%d {' % PORT, local, flags=re.M)
    return vm, local


def request(method, path, host=DL):
    c = http.client.HTTPConnection('127.0.0.1', PORT, timeout=10)
    try:
        c.request(method, path, headers={'Host': host})
        r = c.getresponse()
        r.read()
        return r.status, {k.lower(): v for k, v in r.getheaders()}
    finally:
        c.close()


class LatestUrls(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which('caddy'):
            raise unittest.SkipTest('caddy not installed')
        cls.work = tempfile.mkdtemp(prefix='pf-latest-caddy-')
        cls.root = os.path.join(cls.work, 'root')
        logs = os.path.join(cls.work, 'logs')
        os.makedirs(os.path.join(cls.root, 'dl'))
        os.makedirs(os.path.join(cls.root, 'site'))
        os.makedirs(os.path.join(cls.root, 'etc', 'polyforge', 'site'))
        os.makedirs(logs)
        cls.vm_caddyfile, local = render(cls.root, logs)
        cls.caddyfile = os.path.join(cls.work, 'Caddyfile')
        with open(cls.caddyfile, 'w') as f:
            f.write(local)
        cls.out = open(os.path.join(cls.work, 'caddy.log'), 'wb')
        cls.caddy = subprocess.Popen(['caddy', 'run', '--config', cls.caddyfile, '--adapter', 'caddyfile'],
                                     stdout=cls.out, stderr=subprocess.STDOUT)
        for _ in range(100):
            try:
                request('GET', '/')
                break
            except OSError:
                if cls.caddy.poll() is not None:
                    break
                time.sleep(0.1)
        if cls.caddy.poll() is not None or not cls.answers():
            cls.caddy.kill()
            cls.out.close()
            with open(cls.out.name, 'rb') as f:
                tail = f.read()[-1500:].decode('utf-8', 'replace')
            raise RuntimeError('caddy did not start:\n' + tail)

    @staticmethod
    def answers():
        try:
            request('GET', '/')
            return True
        except OSError:
            return False

    @classmethod
    def tearDownClass(cls):
        cls.caddy.terminate()
        cls.caddy.wait(10)
        cls.out.close()
        if not os.environ.get('KEEP_T'):
            shutil.rmtree(cls.work, True)

    def setUp(self):
        # A fresh channel root per test, at the path Caddy serves.
        for name in os.listdir(self.root):
            full = os.path.join(self.root, name)
            shutil.rmtree(full) if os.path.isdir(full) else os.unlink(full)
        os.makedirs(os.path.join(self.root, 'dl'))
        t.pfc.ROOT = self.root
        self.r = t.Root.__new__(t.Root)
        self.r.dir, self.r.n = self.root, 0

    def publish(self, version, extra=None, channel='dev', dmg_bytes=None):
        files = self.r.mac(version, channel=channel, dmg_bytes=dmg_bytes)
        files.update(extra or {})
        t.promote(self.r, self.r.run(version, files, channel=channel), version)

    def assert_redirect(self, path, target):
        for method in ('GET', 'HEAD'):
            status, h = request(method, path)
            self.assertEqual(status, 302, (method, path, h))
            self.assertEqual(h.get('location'), f'https://{DL}{target}', (method, path))
            self.assertEqual(h.get('cache-control'), 'no-cache', (method, path))
            self.assertEqual(h.get('strict-transport-security'), 'max-age=31536000')
            self.assertNotIn('server', h)

    def test_the_vm_caddyfile_validates(self):
        f = os.path.join(self.work, 'Caddyfile.vm')
        with open(f, 'w') as fh:
            fh.write(self.vm_caddyfile)
        out = subprocess.run(['caddy', 'adapt', '--config', f, '--adapter', 'caddyfile'], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr[-2000:])

    def test_dev_hashes_are_vm_local_and_uncached(self):
        path = os.path.join(self.root, 'etc', 'polyforge', 'site', 'dev-channel-hashes')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.assertEqual(request('GET', '/dev-channel-hashes', SITE)[0], 404)
        with open(path, 'w') as f:
            f.write('a' * 64 + '\n')
        for method in ('GET', 'HEAD'):
            status, h = request(method, '/dev-channel-hashes', SITE)
            self.assertEqual(status, 200)
            self.assertEqual(h.get('cache-control'), 'no-store')
            self.assertTrue(h.get('content-type', '').startswith('text/plain'))
        self.assertEqual(request('GET', '/dev-channel-hashes', DL)[0], 404)
        self.assertEqual(request('POST', '/dev-channel-hashes', SITE)[0], 405)
        self.assertEqual(request('GET', '/etc/polyforge/site/dev-channel-hashes', SITE)[0], 404)
        with open(path, 'w') as f:
            f.write('b' * 64 + '\n')
        self.assertEqual(request('GET', '/dev-channel-hashes', SITE)[0], 200)
        os.unlink(path)
        self.assertEqual(request('GET', '/dev-channel-hashes', SITE)[0], 404)

    def test_no_live_pointer_is_404(self):
        for ch in ('release', 'rc', 'dev'):
            for series in ('mac', 'installer', 'base/amd64', 'android'):
                self.assertEqual(request('GET', f'/channels/{ch}/{series}/latest')[0], 404, (ch, series))
            self.assertEqual(request('GET', f'/channels/{ch}/mac/latest.dmg')[0], 404, ch)

    def test_latest_follows_promote_and_revert_without_reload(self):
        self.publish('0.3.0-dev.27')
        self.assert_redirect('/channels/dev/mac/latest', '/channels/dev/mac/Polyforge-0.3.0-dev.27-arm64.zip')
        status, h = request('GET', '/channels/dev/mac/Polyforge-0.3.0-dev.27-arm64.zip')
        self.assertEqual((status, h.get('cache-control')), (200, 'public, max-age=31536000, immutable'), 'versioned file')
        self.assertEqual(request('GET', '/channels/dev/mac/manifest.json')[1].get('cache-control'), 'no-cache')
        self.publish('0.3.0-dev.28')
        self.assert_redirect('/channels/dev/mac/latest', '/channels/dev/mac/Polyforge-0.3.0-dev.28-arm64.zip')
        rc, _, err = t.call('revert', 'dev', 'mac', '--to-version', '0.3.0-dev.27', '--confirm', '0.3.0-dev.27')
        self.assertEqual(rc, 0, err)
        self.assert_redirect('/channels/dev/mac/latest', '/channels/dev/mac/Polyforge-0.3.0-dev.27-arm64.zip')
        self.assertIsNone(self.caddy.poll(), 'the same Caddy process throughout (no reload, no restart)')

    def test_every_kind(self):
        base, inst, apk = b'base', b'installer', b'apk'
        extra = {**t.single('dev', 'base/amd64', 'base', '0.3.0-dev.27', base, 'polyforge-base-0.3.0-dev.27-amd64.tar.zst'),
                 **t.single('dev', 'installer', 'installer', '0.3.0-dev.27', inst, 'polyforge-host-installer-v0.3.0-dev.27.tar.gz'),
                 **t.single('dev', 'android', 'android-apk', '0.3.0-dev.27', apk, 'polyforge-android-0.3.0-dev.27+4-arm64.apk')}
        self.publish('0.3.0-dev.27', extra)
        self.assert_redirect('/channels/dev/base/amd64/latest', '/channels/dev/base/amd64/polyforge-base-0.3.0-dev.27-amd64.tar.zst')
        self.assert_redirect('/channels/dev/installer/latest', '/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.27.tar.gz')
        self.assert_redirect('/channels/dev/android/latest', '/channels/dev/android/polyforge-android-0.3.0-dev.27+4-arm64.apk')
        self.assertEqual(request('GET', '/channels/dev/bundle/amd64/latest')[0], 404, 'bundles have no single file')
        self.assertEqual(request('GET', '/channels/rc/android/latest')[0], 404, 'rc has no pointer')

    def test_mac_dmg_latest_follows_the_mac_pointer(self):
        self.assertEqual(request('GET', '/channels/dev/mac/latest.dmg')[0], 404, 'no live pointer')
        self.publish('0.3.0-dev.27')
        self.assertEqual(request('GET', '/channels/dev/mac/latest.dmg')[0], 404, 'the live release has no DMG')
        self.publish('0.3.0-dev.28', dmg_bytes=b'dmg 28')
        self.assert_redirect('/channels/dev/mac/latest.dmg', '/channels/dev/mac/Polyforge-0.3.0-dev.28-arm64.dmg')
        self.assert_redirect('/channels/dev/mac/latest', '/channels/dev/mac/Polyforge-0.3.0-dev.28-arm64.zip')
        status, h = request('GET', '/channels/dev/mac/Polyforge-0.3.0-dev.28-arm64.dmg')
        self.assertEqual((status, h.get('cache-control'), h.get('content-type')),
                         (200, 'public, max-age=31536000, immutable', 'application/x-apple-diskimage'), 'versioned DMG')
        self.assertEqual(request('POST', '/channels/dev/mac/latest.dmg')[0], 405)
        self.assertEqual(request('GET', '/channels/release/mac/latest.dmg')[0], 404, 'release has no pointer')
        rc, _, err = t.call('revert', 'dev', 'mac', '--to-version', '0.3.0-dev.27', '--confirm', '0.3.0-dev.27')
        self.assertEqual(rc, 0, err)
        self.assertEqual(request('GET', '/channels/dev/mac/latest.dmg')[0], 404, 'back on a release without a DMG')
        self.assertIsNone(self.caddy.poll(), 'no reload')

    def test_every_public_channel_has_its_aliases(self):
        for ch in ('release', 'rc', 'dev'):
            self.publish('0.3.0-rc.4', channel=ch, dmg_bytes=b'dmg ' + ch.encode())
            self.assert_redirect(f'/channels/{ch}/mac/latest', f'/channels/{ch}/mac/Polyforge-0.3.0-rc.4-arm64.zip')
            self.assert_redirect(f'/channels/{ch}/mac/latest.dmg', f'/channels/{ch}/mac/Polyforge-0.3.0-rc.4-arm64.dmg')
        self.assertEqual(request('GET', '/channels/stable/mac/latest')[0], 404, 'no stable channel')

    def test_only_public_channels_and_only_get_head(self):
        self.publish('0.0.1-dev.1', channel='test')
        self.assertTrue(os.path.exists(os.path.join(self.root, 'latest/test/mac')))
        self.assertEqual(request('GET', '/channels/test/mac/latest')[0], 404, 'the test channel has no public alias')
        self.publish('0.3.0-dev.27')
        self.assertEqual(request('POST', '/channels/dev/mac/latest')[0], 405)
        self.assertEqual(request('GET', '/channels/dev/mac/latest/')[0], 404)
        self.assertEqual(request('GET', '/channels/dev/mac/latest', host=SITE)[0], 404, 'only on the dl host')


if __name__ == '__main__':
    unittest.main(verbosity=1)
