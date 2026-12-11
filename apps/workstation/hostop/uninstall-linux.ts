import { closeSync, fsyncSync, openSync, readFileSync, readlinkSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { command, installed, node, pfWrapper, renderRootSetup, requireRootControlled, sudoersPath, sync, systemctl, tailscale, units, versionName, type Account, type Command } from './linux.ts';
import { OpError } from './operations.ts';
import type { UninstallPlatform } from './uninstall.ts';

export const retiredInstall = (install: string) => `${install}.uninstalled`;
const fail = (code: string): never => { throw new OpError(code); };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const parse = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };

interface Layout { install: string; state: string; entry: string }
interface System {
  cmd: Command;
  unitsDir: string;
  sudoers: string;
  secure(path: string): void;
  mounts(): string;
}
const linux: System = { cmd: command, unitsDir: '/etc/systemd/system', sudoers: sudoersPath, secure: requireRootControlled,
  mounts: () => readFileSync('/proc/self/mountinfo', 'utf8') };

export function rootUninstallPlatform(account: Account, layout: Layout, version: string, system: System = linux): UninstallPlatform {
  if (account.uid !== 0 || account.name !== 'root') fail('hostop-uninstall-root-required');
  if (!versionName(version)) fail('hostop-version-invalid');
  const { install, state, entry } = layout;
  const archive = retiredInstall(install), host = join(state, 'host');
  const bundle = join(install, 'releases', version);
  const spec = renderRootSetup(account);
  const unitFiles = [[units[1], spec.station], [units[0], spec.hub]] as const;
  const unitFile = (name: string) => join(system.unitsDir, name);
  const exec = (path: string, args: string[], timeout?: number) => system.cmd(path, args, account.home, timeout);
  const check = async (path: string, args: string[], code: string, timeout?: number) => {
    const result = await exec(path, args, timeout);
    if (result.code) fail(code);
    return result.stdout;
  };
  const checkedUnit = (name: string, contents: string) => installed(unitFile(name), contents, 0o644);
  const unitStatus = async (name: string) => {
    const raw = await check(systemctl, ['show', '--all', '--property=Id,LoadState,FragmentPath,DropInPaths,ActiveState,UnitFileState,NeedDaemonReload', name], 'hostop-uninstall-systemd-show');
    const props = new Map(raw.trimEnd().split('\n').map(line => {
      const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)] as const;
    }));
    return props;
  };
  const loaded = async (name: string) => {
    const props = await unitStatus(name);
    if (props.get('Id') !== name || props.get('LoadState') !== 'loaded' || props.get('FragmentPath') !== unitFile(name) ||
        props.get('DropInPaths') !== '' || props.get('NeedDaemonReload') !== 'no') fail('hostop-uninstall-unit-provenance');
    return props;
  };
  const hostSettings = () => {
    const path = join(host, 'host.json');
    if (!node(path)?.isFile()) return fail('hostop-uninstall-config-invalid');
    system.secure(path);
    const { port, origin, preview } = object(parse(readFileSync(path, 'utf8')));
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65534 || port === 8419 || port === 8420)
      return fail('hostop-uninstall-config-invalid');
    if (origin === `http://127.0.0.1:${port}` && preview === `http://127.0.0.1:${port + 1}`) return { port };
    const dns = typeof origin === 'string' && /^https:\/\/((?:[a-z0-9-]+\.){2,}ts\.net)$/.exec(origin)?.[1];
    if (!dns || preview !== `https://${dns}:8443`) return fail('hostop-uninstall-config-invalid');
    return { port, dns };
  };
  const noMounts = () => {
    const rows = system.mounts().trim().split('\n');
    for (const row of rows) {
      const field = row.split(' ')[4];
      if (!field || !field.startsWith('/')) fail('hostop-uninstall-mountinfo-invalid');
      const path = field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      if (path === install || path.startsWith(`${install}/`)) fail('hostop-uninstall-installation-mounted');
    }
  };
  const validateTree = (tree: string) => {
    if (!node(tree)?.isDirectory()) fail('hostop-uninstall-installation-invalid');
    system.secure(tree);
    const selected = join(tree, 'current');
    if (!node(selected)?.isSymbolicLink() || readlinkSync(selected) !== `releases/${version}`) fail('hostop-current-mismatch');
    const release = join(tree, 'releases', version);
    for (const file of ['runtime/bin/node', 'hostop/hostop.mjs', '.release.json']) {
      const path = join(release, file);
      if (!node(path)?.isFile()) fail('hostop-uninstall-release-invalid');
      system.secure(path);
    }
    if (object(parse(readFileSync(join(release, '.release.json'), 'utf8'))).version !== version) fail('hostop-uninstall-release-invalid');
  };
  const pause = async (action: 'pause' | 'resume') => {
    const pf = join(bundle, 'bin/pf');
    if (!node(pf)?.isFile()) fail('hostop-uninstall-release-invalid');
    system.secure(pf);
    const reply = object(parse(await check(pf, ['--json', action, '--host'], `hostop-${action}-failed`)));
    if (action === 'resume' && reply.paused === false) return false;
    if (action === 'pause' && reply.paused === true && typeof reply.idle === 'boolean') return reply.idle;
    return fail(`hostop-${action}-failed`);
  };
  return {
    sleep,
    async preflight() {
      system.secure(dirname(install));
      if (node(archive)) fail('hostop-uninstall-archive-exists');
      validateTree(install);
      noMounts();
      system.secure(system.unitsDir);
      system.secure(dirname(entry));
      if (node(system.sudoers)) fail('hostop-uninstall-root-provenance');
      if (!installed(entry, pfWrapper(install), 0o755)) fail('hostop-uninstall-entry-missing');
      hostSettings();
      for (const [name, content] of unitFiles) {
        if (!checkedUnit(name, content)) fail('hostop-uninstall-unit-missing');
        await loaded(name);
      }
    },
    async pause() {
      const unit = await loaded(units[1]);
      if (unit.get('ActiveState') === 'inactive' || unit.get('ActiveState') === 'failed') return true;
      return pause('pause');
    },
    async resume() {
      const unit = await loaded(units[1]);
      if (unit.get('ActiveState') !== 'inactive' && unit.get('ActiveState') !== 'failed') await pause('resume');
    },
    async stop() {
      const hold = join(host, 'hold');
      const st = node(hold);
      if (st && (!st.isFile() || st.uid !== 0 || st.mode & 0o022)) fail('hostop-hold-invalid');
      if (!st) {
        const fd = openSync(hold, 'wx', 0o600);
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      sync(host);
      for (const [name, content] of unitFiles) {
        if (!checkedUnit(name, content)) fail('hostop-uninstall-unit-missing');
        await loaded(name);
        await check(systemctl, ['stop', name], 'hostop-uninstall-systemd-stop', 120_000);
        if ((await loaded(name)).get('ActiveState') !== 'inactive') fail('hostop-uninstall-unit-running');
      }
    },
    async removeUnits() {
      system.secure(system.unitsDir);
      for (const [name, content] of unitFiles) {
        if (!checkedUnit(name, content)) continue;
        if ((await loaded(name)).get('ActiveState') !== 'inactive') fail('hostop-uninstall-unit-running');
        await check(systemctl, ['disable', name], 'hostop-uninstall-systemd-disable');
        const after = await loaded(name);
        if (after.get('ActiveState') !== 'inactive' || after.get('UnitFileState') !== 'disabled') fail('hostop-uninstall-unit-not-disabled');
        if (checkedUnit(name, content)) unlinkSync(unitFile(name));
      }
      sync(system.unitsDir);
      await check(systemctl, ['daemon-reload'], 'hostop-uninstall-systemd-reload');
      for (const [name] of unitFiles) {
        // An absent unit may make show exit nonzero; only an explicit not-found and inactive pair proves removal.
        const result = await exec(systemctl, ['show', '--property=LoadState,ActiveState', name]);
        const lines = result.stdout.trim().split('\n');
        if (!lines.includes('LoadState=not-found') || !lines.includes('ActiveState=inactive')) fail('hostop-uninstall-unit-still-loaded');
      }
    },
    async removeServe(note) {
      const { port, dns } = hostSettings();
      if (!dns) return;
      const status = object(parse(await check(tailscale, ['status', '--json'], 'hostop-uninstall-tailscale-status')));
      if (status.BackendState !== 'Running' || typeof object(status.Self).DNSName !== 'string') fail('hostop-uninstall-tailscale-status');
      if (String(object(status.Self).DNSName).replace(/\.$/, '') !== dns) { note('hostop-serve-node-changed'); return; }
      const configNow = async () => {
        const text = await check(tailscale, ['serve', 'status', '--json'], 'hostop-uninstall-serve-status');
        if (text.trim() === 'null') return {};
        const raw = parse(text);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('hostop-uninstall-serve-status');
        const config = object(raw);
        for (const key of ['TCP', 'Web', 'AllowFunnel']) {
          const field = config[key];
          if (field != null && (typeof field !== 'object' || Array.isArray(field))) fail('hostop-uninstall-serve-status');
        }
        return config;
      };
      const mappingsAt = (config: Record<string, unknown>, port: number) => Object.entries(object(config.Web)).filter(([key]) => key.endsWith(`:${port}`));
      for (const [external, local] of [[443, port], [8443, port + 1]]) {
        const config = await configNow(), hostPort = `${dns}:${external}`;
        const route = object(config.TCP)[String(external)], mappings = mappingsAt(config, external);
        if (!route && mappings.length === 0) continue;
        const handlers = object(object(mappings[0]?.[1]).Handlers);
        const handler = object(handlers['/']);
        if (Object.keys(config).some(key => !['TCP', 'Web', 'AllowFunnel'].includes(key)) ||
            Object.entries(object(config.AllowFunnel)).some(([key, allowed]) => key.endsWith(`:${external}`) && allowed) ||
            mappings.length !== 1 || mappings[0][0] !== hostPort || Object.keys(object(route)).length !== 1 || object(route).HTTPS !== true ||
            Object.keys(handlers).length !== 1 || Object.keys(handler).length !== 1 || handler.Proxy !== `http://127.0.0.1:${local}`) {
          note(`hostop-serve-${external}-not-owned`);
          continue;
        }
        await check(tailscale, ['serve', '--bg', `--https=${external}`, 'off'], 'hostop-uninstall-serve-off');
        const after = await configNow();
        if (object(after.TCP)[String(external)] || mappingsAt(after, external).length) fail('hostop-uninstall-serve-still-active');
      }
    },
    async removeEntry() {
      system.secure(dirname(entry));
      if (installed(entry, pfWrapper(install), 0o755)) unlinkSync(entry);
      sync(dirname(entry));
    },
    async retireInstallation() {
      system.secure(dirname(install));
      if (!node(install)) {
        validateTree(archive);
      } else {
        if (node(archive)) fail('hostop-uninstall-archive-exists');
        validateTree(install);
        noMounts();
        // Rename leaves the same verified runtime and script available for replay until terminal is durable.
        renameSync(install, archive);
      }
      sync(dirname(install));
    },
  };
}
