#!/usr/bin/env python3
"""Release gate 1 (lib/gates/secret-scan.py; from PUBREL's secret-scan-deep.py with REL6's two regex fixes): every file
a release publishes, every leaf of every archive in it (zip/apk/jar, tar, gzip, zstd, by magic, nested to depth 8),
searched for the signing key and for generic secrets.

  python3 -I secret-scan.py [--cache DIR] [--allow FILE] [--expect-key-id ID] [--jobs N] [--hits FILE] FILE... < key.pem
  python3 -I secret-scan.py --self-test      throwaway keys: one hidden in nested archives and in a zero-filled file is
                                             found, the other is not; the cache replays hits for its own key only
  python3 -I secret-scan.py --fuzz SECONDS   every pattern on 8 MB pathological inputs finishes within SECONDS of CPU time

The private key arrives on stdin only: never printed, written, logged or put in argv (openssl derives its public half
from a pipe). Needles: the raw 32-byte Ed25519 seed, the PKCS#8 DER, their base64/base64url/hex forms, every PEM body
line. --expect-key-id (dev-<16 hex> or the 16 hex) refuses another key.
Speed (RELFLOW B): a cache keyed by sha256(content) + this scanner's own sha256 + the key's SPKI sha256, per archive
(every zip/gzip/zstd node and every tar that is not just a gzip/zstd's payload) and per leaf (16 KiB to 64 MiB):
unchanged content replays its recorded hits instead of being read. Cache entries hold categories, member paths and
match digests only. Zero bytes: an all-zero window costs one compare; in other windows all-zero 64 KiB blocks are
skipped (no pattern matches a zero byte and no needle holds 64 KiB of them; 4 KiB margins keep a needle that ends in
zero bytes).
Output (stdout): one line per hit `VERDICT<TAB>CATEGORY<TAB>PATH<TAB>MATCH` (MATCH: 16 hex of sha256 of the matched
bytes for pattern hits, '-' otherwise; never content), then one summary line. --hits writes the hit lines to FILE.
Verdicts: BLOCK (devkey-*, ERROR-*, and every other category unless the allowlist names it), ALLOW <reason> (--allow
FILE: `CATEGORY<TAB>sha:<16 hex>|name:<basename glob><TAB>reason` lines), REPORT (pem-private-key-header-only,
bearer-literal-binary: format literals inside binaries, kept for the record). Progress lines go to stderr at least
every 10 s while it works. Exit 0 = no BLOCK, 1 = BLOCK, 2 = usage or key error.
"""
import base64
import fnmatch
import gzip
import hashlib
import io
import json
import multiprocessing
import os
import random
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile

SCANNER = hashlib.sha256(open(__file__, 'rb').read()).hexdigest()[:16]
TMP = os.environ.get('SCAN_TMP') or tempfile.gettempdir()
WINDOW = 64 << 20          # bytes read per window of a large leaf
OVERLAP = 1 << 20          # carried into the next window (a match across the boundary)
BLOCK = 64 << 10           # zero-skip granularity inside a window
MARGIN = 4 << 10           # kept around every non-zero block
CACHE_MIN = 16 << 10       # smaller leaves are scanned again (cheaper than an entry)
MAX_DISTINCT = 20          # distinct matches recorded per category and leaf; more is itself a BLOCK ('overflow')
MAX_DEPTH = 8
PROGRESS_EVERY = 10.0
ZERO_BLOCK = bytes(BLOCK)
ZERO_CHUNK = bytes(4 << 20)

WORDDASH = frozenset(b'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-')
UPPERNUM = frozenset(b'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')


def not_after(chars):
    """A filter: the match is not preceded by one of CHARS (a lookbehind kept out of the regex so that the regex starts
    with a literal and the engine skips ahead fast; a rejected match only spans CHARS, so no valid match hides in it)."""
    return lambda data, m: m.start() == 0 or data[m.start() - 1] not in chars


def at_line_start(data, m):
    """(?m)^[ \\t]* before the match, checked backwards over the blanks only (C-speed rstrip on growing chunks: a
    candidate costs its own run of blanks, and runs of different candidates do not overlap)."""
    j, size = m.start(), 64
    while j > 0:
        lo = max(0, j - size)
        kept = data[lo:j].rstrip(b' \t')
        if kept:
            return kept[-1] == 10
        j, size = lo, min(size * 4, 1 << 20)
    return True


# category -> [(regex, filter or None)]; every regex starts with a literal (fast skip) and is linear (fuzzed).
PATTERNS = {
    'pem-private-key-block': [(re.compile(rb'-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[A-Za-z0-9+/=\s\\]{48,16384}?'
                                          rb'-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----'), None)],
    'pem-private-key-header-only': [(re.compile(rb'-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----'), None)],
    'openai-like-sk': [(re.compile(rb'sk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}'), not_after(WORDDASH))],
    'tailscale-authkey': [(re.compile(rb'tskey-(?:auth|api|client|scim|webhook)-[A-Za-z0-9]{6,}-[A-Za-z0-9]{10,}'), None)],
    'headscale-preauth': [(re.compile(rb'hskey-(?:auth|api)-[A-Za-z0-9_-]{8,}'), None)],
    'bearer-literal': [(re.compile(rb'Bearer [A-Za-z0-9._~+/-]{24,}={0,2}(?![A-Za-z0-9])'), None)],
    'github-token': [(re.compile(rb'gh[pousr]_[A-Za-z0-9]{36}'), None), (re.compile(rb'github_pat_[A-Za-z0-9_]{40,}'), None)],
    'aws-access-key': [(re.compile(rb'A[KS]IA[0-9A-Z]{16}(?![A-Z0-9])'), not_after(UPPERNUM))],
    'aws-secret-assign': [(re.compile(rb'aws_secret_access_key\s*[=:]\s*["\']?[A-Za-z0-9/+]{40}'), None)],
    'gcp-service-account': [(re.compile(rb'"type"\s*:\s*"service_account"'), None)],
    'polyforge-cli-key': [(re.compile(word + rb'[ \t]*=[ \t]*"[A-Za-z0-9._-]{20,}"'), at_line_start)
                          for word in (rb'api_key', rb'token', rb'secret')],
}
NAME_PATTERNS = {   # category -> regex on a member's basename
    'secret-file-kiri-workstation-secret': re.compile(r'^kiri-workstation-secret$'),
    'secret-file-cli-toml': re.compile(r'^cli[-_.].*\.toml$|^cli\.toml$'),
    'secret-file-private-key-name': re.compile(r'^(?:private\.pem|id_(?:rsa|ed25519|ecdsa)|.*\.key)$'),
    'secret-file-tailscaled-state': re.compile(r'^tailscaled\.state$'),
}
REPORT_ONLY = {'pem-private-key-header-only', 'bearer-literal-binary'}


def kind_of(head):
    if head[:4] == b'PK\x03\x04':
        return 'zip'
    if head[:2] == b'\x1f\x8b':
        return 'gzip'
    if head[:4] == b'\x28\xb5\x2f\xfd':
        return 'zstd'
    if len(head) > 262 and head[257:262] == b'ustar':
        return 'tar'
    return None


def all_zero(data, lo=0, hi=None):
    hi = len(data) if hi is None else hi
    step = len(ZERO_CHUNK)
    for i in range(lo, hi, step):
        j = min(i + step, hi)
        if data[i:j] != ZERO_CHUNK[:j - i]:
            return False
    return True


def nonzero_ranges(data):
    """[(start, end)] of DATA outside its all-zero 64 KiB blocks, each widened by MARGIN, merged."""
    n = len(data)
    if all_zero(data):
        return []
    ranges, cur = [], None
    for i in range(0, n, BLOCK):
        j = min(i + BLOCK, n)
        if data[i:j] == ZERO_BLOCK[:j - i]:
            if cur is not None:
                ranges.append((cur, i))
                cur = None
        elif cur is None:
            cur = i
    if cur is not None:
        ranges.append((cur, n))
    out = []
    for s, e in ranges:
        s, e = max(0, s - MARGIN), min(n, e + MARGIN)
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], e)
        else:
            out.append((s, e))
    return out


def needles_of(pem):
    body_lines = [line for line in pem.splitlines() if line and not line.startswith(b'-----')]
    der = base64.b64decode(b''.join(body_lines))
    if len(der) != 48 or not der.startswith(bytes.fromhex('302e020100300506032b657004220420')):
        raise ValueError('stdin is not an Ed25519 PKCS#8 private key')
    seed = der[16:]
    needles = {
        'devkey-seed-raw': seed, 'devkey-der': der, 'devkey-der-b64': base64.b64encode(der),
        'devkey-seed-b64': base64.b64encode(seed).rstrip(b'='),
        'devkey-seed-b64url': base64.urlsafe_b64encode(seed).rstrip(b'='),
        'devkey-seed-hex': seed.hex().encode(), 'devkey-seed-HEX': seed.hex().upper().encode(),
    }
    for i, line in enumerate(body_lines):
        if len(line) >= 24:
            needles[f'devkey-pem-line{i}'] = line
    return needles


def spki_sha256(pem):
    """sha256 of the key's public half (SPKI DER), from openssl reading the PEM on a pipe."""
    proc = subprocess.run(['openssl', 'pkey', '-pubout', '-outform', 'DER'], input=pem, capture_output=True, check=False)
    if proc.returncode != 0 or len(proc.stdout) != 44:
        raise ValueError('openssl could not derive the public key')
    return hashlib.sha256(proc.stdout).hexdigest()


class _Raw(io.RawIOBase):
    """Any object with read(n) as a raw stream (tarfile/zipfile/gzip members, pipes)."""
    def __init__(self, f):
        self.f = f

    def readable(self):
        return True

    def readinto(self, b):
        data = self.f.read(len(b))
        b[:len(data)] = data
        return len(data)


def buffered(stream):
    return stream if isinstance(stream, io.BufferedReader) else io.BufferedReader(_Raw(stream), 1 << 16)


class Cache:
    """CACHE_DIR/<scanner sha>/<key SPKI sha>/seg-*.jsonl: {"k": "a:<sha256>"|"l:<sha256>", "h": [[cat, rel path, match]]}.
    Every process appends to a segment of its own (one line per entry, flushed): concurrent runs never collide."""
    def __init__(self, root, keyhash):
        self.dir = os.path.join(root, SCANNER, keyhash) if root else None
        self.map, self.out = {}, None
        if not self.dir:
            return
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        for name in sorted(os.listdir(self.dir)):
            if not name.endswith('.jsonl'):
                continue
            with open(os.path.join(self.dir, name), 'rb') as f:
                for line in f:
                    try:
                        entry = json.loads(line)
                    except ValueError:
                        continue   # a run killed mid-line
                    if isinstance(entry, dict) and isinstance(entry.get('k'), str) and isinstance(entry.get('h'), list) and \
                            all(isinstance(h, list) and len(h) == 3 and all(isinstance(x, str) for x in h) for h in entry['h']):
                        self.map[entry['k']] = entry['h']

    def get(self, key):
        return self.map.get(key)

    def put(self, key, hits):
        if not self.dir or key in self.map:
            return
        self.map[key] = hits
        if self.out is None:
            name = f'seg-{time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())}-{os.getpid()}-{random.getrandbits(32):08x}.jsonl'
            self.out = open(os.path.join(self.dir, name), 'a', encoding='utf8')
        self.out.write(json.dumps({'k': key, 'h': hits}, separators=(',', ':')) + '\n')
        self.out.flush()

    def close(self):
        if self.out:
            self.out.close()
            self.out = None


class Scanner:
    def __init__(self, needles, cache):
        self.needles, self.cache = needles, cache
        self.hits = []   # (category, path, match)
        self.counts = dict(files=0, leaves=0, archives=0, bytes=0, zero_skipped=0, cached_archives=0, cached_leaves=0)
        self.last_progress = time.monotonic()

    def hit(self, cat, path, match='-'):
        self.hits.append((cat, path, match))

    def progress(self, path):
        now = time.monotonic()
        if now - self.last_progress >= PROGRESS_EVERY:
            self.last_progress = now
            c = self.counts
            print(f"progress: {c['leaves']} leaves, {c['bytes']} bytes ({c['zero_skipped']} zero), "
                  f"{c['cached_archives']}+{c['cached_leaves']} cached, at {path[:200]}", file=sys.stderr, flush=True)

    def replay(self, path, entries):
        for cat, rel, match in entries:
            self.hit(cat, path + rel, match)

    def scan_file(self, path):
        self.counts['files'] += 1
        with open(path, 'rb') as f:
            head = f.peek(512)[:512]
            kind = kind_of(head)
            if kind is None:
                self.leaf(path, f)
                return
            sha = hashlib.sha256()
            while chunk := f.read(1 << 20):
                sha.update(chunk)
            f.seek(0)
            self.keyed_archive(path, kind, f, sha.hexdigest(), 0)

    def walk(self, path, stream, depth, keyable=True):
        """STREAM: one file from its first byte. keyable False: a gzip/zstd's payload tar (the wrapper's key covers it)."""
        br = buffered(stream)
        kind = kind_of(br.peek(512)[:512]) if depth < MAX_DEPTH else None
        if kind is None:
            self.leaf(path, br)
        elif kind == 'tar' and not keyable:
            self.counts['archives'] += 1
            self.archive(path, kind, br, depth)
        else:
            sha = hashlib.sha256()
            with tempfile.TemporaryFile(dir=TMP) as spool:
                while chunk := br.read(1 << 20):
                    sha.update(chunk)
                    spool.write(chunk)
                    self.progress(path)
                spool.seek(0)
                self.keyed_archive(path, kind, spool, sha.hexdigest(), depth)

    def keyed_archive(self, path, kind, f, sha, depth):
        self.counts['archives'] += 1
        key = 'a:' + sha
        cached = self.cache.get(key)
        if cached is not None:
            self.counts['cached_archives'] += 1
            self.replay(path, cached)
            return
        start = len(self.hits)
        self.archive(path, kind, f, depth)
        found = self.hits[start:]
        if not any(cat.startswith('ERROR-') for cat, _, _ in found):
            self.cache.put(key, [[cat, p[len(path):], m] for cat, p, m in found])

    def archive(self, path, kind, f, depth):
        try:
            if kind == 'zip':
                with zipfile.ZipFile(f) as z:
                    for info in z.infolist():
                        if not info.is_dir():
                            with z.open(info) as member:
                                self.walk(f'{path}!{info.filename}', member, depth + 1)
            elif kind == 'gzip':
                self.walk(path + '!<gunzip>', gzip.GzipFile(fileobj=f), depth + 1, keyable=False)
            elif kind == 'zstd':
                f.seek(0)
                proc = subprocess.Popen(['zstd', '-dcq'], stdin=f, stdout=subprocess.PIPE)
                try:
                    self.walk(path + '!<unzstd>', proc.stdout, depth + 1, keyable=False)
                    while proc.stdout.read(1 << 20):
                        pass
                finally:
                    proc.stdout.close()
                    rc = proc.wait()
                if rc != 0:
                    raise RuntimeError(f'zstd exit {rc}')
            elif kind == 'tar':
                with tarfile.open(fileobj=f, mode='r|') as t:
                    for m in t:
                        if m.isfile():
                            self.walk(f'{path}!{m.name}', t.extractfile(m), depth + 1)
                        elif m.issym() or m.islnk():
                            base = m.name.rsplit('/', 1)[-1]
                            for cat, rx in NAME_PATTERNS.items():
                                if rx.search(base):
                                    self.hit(cat + '(link)', f'{path}!{m.name}')
        except Exception as e:   # one unreadable archive is a blocking hit, the scan goes on
            self.hit('ERROR-unreadable-archive', f'{path} ({type(e).__name__}: {str(e)[:200]})')

    def names(self, path):
        base = path.rsplit('!', 1)[-1].rsplit('/', 1)[-1]
        for cat, rx in NAME_PATTERNS.items():
            if rx.search(base):
                self.hit(cat, path)

    def leaf(self, path, br):
        self.counts['leaves'] += 1
        self.names(path)
        first = br.read(WINDOW)
        rest = br.read(1)
        binary = b'\0' in first[:8192]
        seen = set()
        if not rest:
            self.counts['bytes'] += len(first)
            if len(first) < CACHE_MIN:
                self.content(path, first, binary, seen)
                return
            key = 'l:' + hashlib.sha256(first).hexdigest()
            cached = self.cache.get(key)
            if cached is not None:
                self.counts['cached_leaves'] += 1
                self.replay(path, cached)
                return
            start = len(self.hits)
            self.content(path, first, binary, seen)
            self.cache.put(key, [[cat, '', m] for cat, _, m in self.hits[start:]])
            return
        window = first + rest
        self.counts['bytes'] += len(window)
        while True:
            self.content(path, window, binary, seen)
            more = br.read(WINDOW)
            if not more:
                break
            self.counts['bytes'] += len(more)
            window = window[-OVERLAP:] + more

    def content(self, path, data, binary, seen):
        self.progress(path)
        ranges = nonzero_ranges(data)
        self.counts['zero_skipped'] += len(data) - sum(e - s for s, e in ranges)
        if not ranges:
            return
        for cat, needle in self.needles.items():
            if cat not in seen and any(data.find(needle, s, e) != -1 for s, e in ranges):
                seen.add(cat)
                self.hit(cat, path)
        for cat, rules in PATTERNS.items():
            name = 'bearer-literal-binary' if cat == 'bearer-literal' and binary else cat
            for rx, keep in rules:
                for s, e in ranges:
                    for m in rx.finditer(data, s, e):
                        if keep and not keep(data, m):
                            continue
                        digest = hashlib.sha256(m.group()).hexdigest()[:16]
                        if (name, digest) in seen:
                            continue
                        distinct = sum(1 for x in seen if isinstance(x, tuple) and x[0] == name)
                        if distinct >= MAX_DISTINCT:
                            if (name, 'overflow') not in seen:
                                seen.add((name, 'overflow'))
                                self.hit(name, path, 'overflow')
                            break
                        seen.add((name, digest))
                        self.hit(name, path, digest)


def load_allow(path):
    rules = []
    if not path:
        return rules
    with open(path, encoding='utf8') as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip('\n')
            if not line.strip() or line.startswith('#'):
                continue
            parts = line.split('\t')
            if len(parts) != 3 or not (re.fullmatch(r'sha:[0-9a-f]{16}', parts[1]) or parts[1].startswith('name:')) or not parts[2].strip():
                raise ValueError(f'{path}:{n}: want CATEGORY<TAB>sha:<16 hex>|name:<glob><TAB>reason')
            rules.append(tuple(parts))
    return rules


def verdict(cat, path, match, allow):
    if cat.startswith(('devkey-', 'ERROR-')):
        return 'BLOCK'
    if cat in REPORT_ONLY:
        return 'REPORT'
    base = path.rsplit('!', 1)[-1].rsplit('/', 1)[-1]
    for acat, key, reason in allow:
        if acat == cat and (key == f'sha:{match}' or (key.startswith('name:') and fnmatch.fnmatchcase(base, key[5:]))):
            return f'ALLOW {reason}'
    return 'BLOCK'


_worker = {}


def _scan_one(path):
    sc = Scanner(_worker['needles'], _worker['cache'])
    print(f'progress: file {path}', file=sys.stderr, flush=True)
    t0 = time.monotonic()
    try:
        sc.scan_file(path)
    except Exception as e:
        sc.hit('ERROR-unreadable-file', f'{path} ({type(e).__name__}: {str(e)[:200]})')
    finally:
        _worker['cache'].close()
    print(f'progress: done {path} in {time.monotonic() - t0:.1f}s', file=sys.stderr, flush=True)
    return sc.hits, sc.counts


def scan(argv):
    import argparse
    ap = argparse.ArgumentParser(prog='secret-scan.py')
    ap.add_argument('--cache')
    ap.add_argument('--allow')
    ap.add_argument('--expect-key-id')
    ap.add_argument('--jobs', type=int, default=1)
    ap.add_argument('--hits')
    ap.add_argument('files', nargs='+')
    a = ap.parse_args(argv)
    pem = sys.stdin.buffer.read()
    try:
        needles = needles_of(pem)
        keyhash = spki_sha256(pem)
    except (ValueError, OSError) as e:
        print(f'error: {e}', file=sys.stderr)
        return 2
    finally:
        del pem
    if a.expect_key_id and keyhash[:16] != a.expect_key_id.rsplit('-', 1)[-1]:
        print(f'error: the key on stdin is not {a.expect_key_id}', file=sys.stderr)
        return 2
    try:
        allow = load_allow(a.allow)
    except (ValueError, OSError) as e:
        print(f'error: {e}', file=sys.stderr)
        return 2
    t0 = time.monotonic()
    _worker['needles'], _worker['cache'] = needles, Cache(a.cache, keyhash)
    files = sorted(a.files, key=lambda p: -os.path.getsize(p) if os.path.isfile(p) else 0)
    if a.jobs > 1 and len(files) > 1:
        with multiprocessing.get_context('fork').Pool(min(a.jobs, len(files))) as pool:
            results = list(pool.imap_unordered(_scan_one, files, chunksize=1))
    else:
        results = [_scan_one(f) for f in files]
    hits, counts = [], {}
    for h, c in results:
        hits += h
        for k, v in c.items():
            counts[k] = counts.get(k, 0) + v
    lines = sorted({(verdict(cat, path, m, allow), cat, path, m) for cat, path, m in hits},
                   key=lambda x: (not x[0].startswith('BLOCK'), x[0].startswith('REPORT'), x[2], x[1], x[3]))
    text = ''.join(f'{v}\t{cat}\t{path}\t{m}\n' for v, cat, path, m in lines)
    sys.stdout.write(text)
    if a.hits:
        with open(a.hits, 'w', encoding='utf8') as f:
            f.write(text)
    blocked = sum(1 for x in lines if x[0] == 'BLOCK')
    allowed = sum(1 for x in lines if x[0].startswith('ALLOW'))
    print(f"summary: {counts.get('files', 0)} files, {counts.get('leaves', 0)} leaves, {counts.get('archives', 0)} archives, "
          f"{counts.get('bytes', 0)} bytes ({counts.get('zero_skipped', 0)} zero-skipped); cache {counts.get('cached_archives', 0)} "
          f"archives + {counts.get('cached_leaves', 0)} leaves replayed; {len(lines)} hit(s): {blocked} BLOCK, {allowed} ALLOW, "
          f"{len(lines) - blocked - allowed} REPORT; scanner {SCANNER}, key {keyhash[:16]}; {time.monotonic() - t0:.1f}s", flush=True)
    return 1 if blocked else 0


# ---------------------------------------------------------------- self-test and fuzz (R/test runs both)
def self_test():
    ok = True

    def check(name, cond):
        nonlocal ok
        ok &= bool(cond)
        print(f"{'PASS' if cond else 'FAIL'} {name}", flush=True)

    # zero-skip ranges: margins reach into the neighbouring zero blocks, an all-zero buffer has none
    data = bytearray(4 * BLOCK)
    data[BLOCK - 3:BLOCK] = b'xyz'
    check('nonzero_ranges: margin into the next zero block', nonzero_ranges(bytes(data)) == [(0, BLOCK + MARGIN)])
    check('nonzero_ranges: all zero → none', nonzero_ranges(bytes(3 * BLOCK)) == [])
    data = bytearray(8 * BLOCK)
    data[5 * BLOCK + 10] = 1
    check('nonzero_ranges: one block in the middle', nonzero_ranges(bytes(data)) == [(5 * BLOCK - MARGIN, 6 * BLOCK + MARGIN)])
    me = os.path.abspath(__file__)
    with tempfile.TemporaryDirectory(dir=TMP) as t:
        def p(name):
            return os.path.join(t, name)
        for k in ('a', 'b'):
            subprocess.run(['openssl', 'genpkey', '-algorithm', 'ed25519', '-out', p(f'k{k}.pem')], check=True, capture_output=True)
        pem_a = open(p('ka.pem'), 'rb').read()
        der_a = base64.b64decode(b''.join(x for x in pem_a.splitlines() if not x.startswith(b'-----')))
        seed_a = der_a[16:]
        os.mkdir(p('d'))
        with open(p('d/blob.bin'), 'wb') as f:
            f.write(os.urandom(5000) + seed_a + os.urandom(5000))
        with open(p('d/id_ed25519'), 'wb') as f:
            f.write(b'not a key, only the name\n')
        with tarfile.open(p('inner.tar'), 'w') as tf:
            tf.add(p('d'), arcname='d')
        subprocess.run(['zstd', '-q', p('inner.tar'), '-o', p('inner.tar.zst')], check=True)
        with open(p('inner.tar.zst'), 'rb') as src, gzip.open(p('mid.gz'), 'wb') as dst:
            shutil.copyfileobj(src, dst)
        with zipfile.ZipFile(p('outer.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
            z.write(p('mid.gz'), 'mid.gz')
        # a sparse 130 MiB file (three windows): the DER in the zero region across the first window boundary
        with open(p('zeros.bin'), 'wb') as f:
            f.truncate(130 << 20)
            f.seek(WINDOW - 20)
            f.write(der_a)
        with open(p('clean.bin'), 'wb') as f:
            f.write(os.urandom(100000))
        fake_body = base64.b64encode(os.urandom(120)).decode()
        with open(p('fake.txt'), 'w') as f:
            f.write(f'-----BEGIN PRIVATE KEY-----\n{fake_body}\n-----END PRIVATE KEY-----\nAuthorization: Bearer {"x" * 30}\n')
        with open(p('fake.bin'), 'wb') as f:
            f.write(b'\0\1\2Bearer ' + b'Y' * 30 + b'\0')

        def run(key, *args):
            with open(p(key), 'rb') as k:
                proc = subprocess.run([sys.executable, '-I', me, *args], stdin=k, capture_output=True, text=True)
            return proc.returncode, proc.stdout, proc.stderr

        files = [p('outer.zip'), p('zeros.bin'), p('clean.bin')]
        rc, out, err = run('ka.pem', '--cache', p('cache'), *files)
        nested = f"{p('outer.zip')}!mid.gz!<gunzip>!<unzstd>!d/blob.bin"
        check('key A: rc 1 (blocking hits)', rc == 1)
        check('key A: the raw seed in zip>gzip>zstd>tar', f'BLOCK\tdevkey-seed-raw\t{nested}\t-' in out)
        check('key A: the DER across a window boundary of a zero-filled file', f"BLOCK\tdevkey-der\t{p('zeros.bin')}\t-" in out)
        check('key A: a private key file name in the tar', f"BLOCK\tsecret-file-private-key-name\t{p('outer.zip')}!mid.gz!<gunzip>!<unzstd>!d/id_ed25519\t-" in out)
        check('key A: nothing in clean.bin', p('clean.bin') not in out)
        check('key A: zero windows skipped', re.search(r'\((\d{9,}) zero-skipped\)', out) is not None)
        rc2, out2, _ = run('ka.pem', '--cache', p('cache'), *files)
        check('key A again: same hits from the cache', rc2 == 1 and out2.split('summary:')[0] == out.split('summary:')[0])
        check('key A again: the archive replayed', re.search(r'cache [1-9]\d* archives', out2) is not None)
        rc, out, _ = run('kb.pem', '--cache', p('cache'), *files)
        blocks = [x.split('\t')[1] for x in out.splitlines() if x.startswith('BLOCK\t')]
        check('key B (same cache): no dev-key hit (the cache is per key), only the file name blocks',
              rc == 1 and 'devkey-' not in out and blocks == ['secret-file-private-key-name'])
        rc, out, _ = run('kb.pem', p('fake.txt'), p('fake.bin'))
        pem_line = [x for x in out.splitlines() if '\tpem-private-key-block\t' in x]
        check('a PEM private key block blocks', rc == 1 and len(pem_line) == 1 and pem_line[0].startswith('BLOCK\t'))
        check('Bearer in text blocks, in a binary is reported', f"BLOCK\tbearer-literal\t{p('fake.txt')}" in out and
              f"REPORT\tbearer-literal-binary\t{p('fake.bin')}" in out)
        digest = pem_line[0].split('\t')[3] if pem_line else 'x'
        bearer = [x.split('\t')[3] for x in out.splitlines() if '\tbearer-literal\t' in x]
        with open(p('allow.tsv'), 'w') as f:
            f.write(f'# test\npem-private-key-block\tsha:{digest}\tself-test fake\nbearer-literal\tsha:{bearer[0] if bearer else "0" * 16}\tself-test\n')
        rc, out, _ = run('kb.pem', '--allow', p('allow.tsv'), p('fake.txt'), p('fake.bin'))
        check('allowlisted by match digest: ALLOW, rc 0', rc == 0 and 'ALLOW self-test fake' in out)
        rc, out, _ = run('kb.pem', '--expect-key-id', 'dev-0000000000000000', p('clean.bin'))
        check('another key than --expect-key-id: rc 2', rc == 2)
        rc1, out1, _ = run('ka.pem', *files)
        rc3, out3, _ = run('ka.pem', '--jobs', '3', *files)
        check('--jobs 3: the same hits as one process', rc1 == rc3 == 1 and ' 3 files,' in out3 and
              out1.split('summary:')[0] == out3.split('summary:')[0])
    print('self-test ' + ('ok' if ok else 'FAILED'), flush=True)
    return 0 if ok else 1


def fuzz(budget):
    # The budget is this process's CPU time per category (time.process_time): what a backtracking regex would blow up;
    # wall time also counts what other processes take on a loaded machine (a release beside other gates).
    n = 8 << 20
    r = random.Random(286)
    inputs = {
        'newlines': b'\n' * n, 'spaces': b' ' * n, 'crlf': b'\r\n' * (n // 2), 'tabs-spaces': b' \t' * (n // 2),
        'A-run': b'A' * n, 'random': bytes(r.getrandbits(8) for _ in range(1 << 16)) * (n >> 16),
        'pem-header-no-end': (b'-----BEGIN PRIVATE KEY-----\n' + b'QUJD' * 4000 + b'\n') * (n // 16030),
        'pem-header-flood': b'-----BEGIN PRIVATE KEY-----\n' * (n // 28),
        'pem-header-base64': b'-----BEGIN PRIVATE KEY-----\n' + b'QUJDRA==\n' * (n // 9),
        'begin-flood': b'-----BEGIN ' * (n // 11), 'begin-caps': b'-----BEGIN ' + b'A A ' * (n // 4),
        'bearer-flood': b'Bearer ' * (n // 7), 'bearer-long': b'Bearer ' + b'a' * n,
        'sk-flood': b'sk-' * (n // 3), 'sk-long': b'sk-' + b'a' * n, 'x-sk-flood': (b'x' + b'sk-' + b'a' * 31 + b' ') * (n // 36),
        'akia-flood': b'AKIA' * (n // 4), 'token-flood': b'token = "' * (n // 9),
        'token-blank-prefix': (b' ' * 4000 + b'token = "' + b'a' * 20 + b'"') * (n // 4030),
        'token-one-line': (b'x token="' + b'a' * 20 + b'" ') * (n // 31), 'ghp-flood': b'ghp_' * (n // 4),
        'aws-secret-flood': b'aws_secret_access_key = ' * (n // 24), 'type-flood': b'"type" : ' * (n // 9),
        'tskey-flood': b'tskey-auth-' * (n // 11),
    }
    worst, ok = 0.0, True
    for name, data in inputs.items():
        for cat, rules in PATTERNS.items():
            t0 = time.process_time()
            for rx, keep in rules:
                for m in rx.finditer(data):
                    if keep:
                        keep(data, m)
            dt = time.process_time() - t0
            worst = max(worst, dt)
            if dt > budget:
                ok = False
                print(f'FAIL {cat} on {name}: {dt:.3f}s > {budget}s', flush=True)
    print(f"fuzz {'ok' if ok else 'FAILED'}: {len(inputs)} inputs × {len(PATTERNS)} patterns, 8 MiB each, slowest {worst:.3f}s CPU", flush=True)
    return 0 if ok else 1


if __name__ == '__main__':
    if sys.argv[1:2] == ['--self-test']:
        sys.exit(self_test())
    if sys.argv[1:2] == ['--fuzz'] and len(sys.argv) == 3:
        sys.exit(fuzz(float(sys.argv[2])))
    sys.exit(scan(sys.argv[1:]))
