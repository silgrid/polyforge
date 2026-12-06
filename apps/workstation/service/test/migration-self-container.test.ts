// carries: apps/workstation/service/migration-samehost.ts
// selfContainerId (polyforge#299): the target host's own container id from the root field of its /etc/hostname,
// /etc/hosts and /etc/resolv.conf mounts only — Docker's <data-root>/containers/<id>/ or Kiri's <run dir>/kiri/<id>/ —
// never from another line of the table: an overlay's upperdir naming the machine's own container (a host nested in a
// machine that is itself a container), or the rootfs mount points of containers the machine runs (a machine running
// Kiri). The shapes below are trimmed copies of real tables (a Docker host container, a Kiri container, a DinD-nested
// one, a host container whose own Kiri runs containers).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selfContainerId } from '../migration-samehost.ts';

const inner = 'b'.repeat(64);
const outer = 'a'.repeat(64);
const child = 'c'.repeat(64);
const line = (id: number, root: string, point: string, rest = 'rw,relatime - xfs /dev/nvme1n1 rw') => `${id} 1 259:1 ${root} ${point} ${rest}`;
const table = (...lines: string[]) => `${lines.join('\n')}\n`;
const proc = line(2, '/', '/proc', 'rw,nosuid - proc proc rw');

test('a Docker container: the id from /etc/hostname\'s root, whatever the data-root', { timeout: 5_000 }, () => {
  for (const dataRoot of ['/var/lib/docker', '/docker', '/data/docker']) {
    const mountinfo = table(
      line(1, '/', '/', 'rw,relatime - overlay overlay rw,lowerdir=/data/docker/overlay2/l/X,upperdir=/data/docker/overlay2/' + '7'.repeat(64) + '/diff'),
      proc,
      line(3, '/code/workstation', '/workspace'),
      line(4, `${dataRoot}/containers/${inner}/hostname`, '/etc/hostname'),
      line(5, `${dataRoot}/containers/${inner}/hosts`, '/etc/hosts'),
      line(6, `${dataRoot}/containers/${inner}/resolv.conf`, '/etc/resolv.conf'));
    assert.equal(selfContainerId(mountinfo), inner, dataRoot);
  }
});

test('a Kiri container: the id from Kiri\'s run directory, not the upperdir', { timeout: 5_000 }, () => {
  const mountinfo = table(
    line(1, '/', '/', `rw,relatime - overlay overlay rw,lowerdir=37bb,upperdir=/var/lib/kiri/containers/${inner}/upper,workdir=/var/lib/kiri/containers/${inner}/work`),
    proc,
    line(3, `/run/kiri/${inner}/hosts`, '/etc/hosts', 'rw,relatime - overlay overlay rw,lowerdir=/x'),
    line(4, `/run/kiri/${inner}/resolv.conf`, '/etc/resolv.conf', 'rw,relatime - overlay overlay rw,lowerdir=/x'),
    line(5, `/run/kiri/${inner}/hostname`, '/etc/hostname', 'rw,relatime - overlay overlay rw,lowerdir=/x'));
  assert.equal(selfContainerId(mountinfo), inner);
});

test('nested: a host on a machine that is itself a Kiri container answers its own id, not the machine\'s', { timeout: 5_000 }, () => {
  // B's /workspace is a bind of a directory of machine M, whose root is Kiri's overlay: that line carries M's id in its
  // super options and comes first.
  const mountinfo = table(
    line(1, '/', '/', 'rw,relatime - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/Y,upperdir=/var/lib/docker/overlay2/' + '9'.repeat(64) + '/diff'),
    proc,
    line(3, '/srv/ws', '/workspace', `rw,relatime - overlay overlay rw,lowerdir=37bb,upperdir=/var/lib/kiri/containers/${outer}/upper,workdir=/var/lib/kiri/containers/${outer}/work`),
    line(4, `/var/lib/docker/containers/${inner}/resolv.conf`, '/etc/resolv.conf'),
    line(5, `/var/lib/docker/containers/${inner}/hostname`, '/etc/hostname'),
    line(6, `/var/lib/docker/containers/${inner}/hosts`, '/etc/hosts'));
  assert.equal(selfContainerId(mountinfo), inner);
});

test('a machine that runs containers of its own: their rootfs mount points are not this process\'s id', { timeout: 5_000 }, () => {
  const kiriChildren = [
    line(7, '/', `/var/lib/polyforge/station/containers/lib/containers/${child}/rootfs`, 'rw,relatime - overlay overlay rw,lowerdir=1d8a'),
    line(8, '/', `/var/lib/docker/containers/${child}/mounts/shm`, 'rw - tmpfs shm rw'),
  ];
  // Not a container (or a container whose /etc mounts are gone, as migx/browser.sh makes this machine look): none.
  assert.equal(selfContainerId(table(line(1, '/', '/', 'rw - ext4 /dev/root rw'), proc, ...kiriChildren)), undefined);
  // A Docker host container running Kiri: its own id still.
  assert.equal(selfContainerId(table(line(1, '/', '/', 'rw - overlay overlay rw'), proc, ...kiriChildren,
    line(9, `/docker/containers/${inner}/hostname`, '/etc/hostname'))), inner);
});

test('only an engine\'s per-container file counts: other roots on the three mount points, other mount points, bad ids', { timeout: 5_000 }, () => {
  for (const mountinfo of [
    table(line(1, '/etc/hostname', '/etc/hostname')),
    table(line(1, `/srv/containers/${inner}/hostname`, '/etc/hostname.bak')),
    table(line(1, `/var/lib/docker/containers/${inner}/config.v2.json`, '/etc/hostname')),
    table(line(1, `/var/lib/docker/containers/${inner.slice(1)}/hostname`, '/etc/hostname')),
    table(line(1, `/var/lib/docker/containers/${inner.toUpperCase()}/hostname`, '/etc/hostname')),
    '',
  ]) assert.equal(selfContainerId(mountinfo), undefined, mountinfo);
});
