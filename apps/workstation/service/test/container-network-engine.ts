// carries: apps/workstation/service/container-network.ts
// 健康检查 › 容器网络 against a real engine (Kiri), by hand: `node --conditions=source test/container-network-engine.ts
// [socket] [prefix]` (default /var/run/docker.sock and pf-e2e-netprobe-; on a shared engine give a prefix of your own).
// It runs the check's one try twice (the second after a leftover of the prefix was planted, as a station killed
// mid-try leaves one) and prints one JSON line: each row, and what of the prefix is left afterwards — nothing. Exit 0
// when both rows pass and nothing is left; a kernel without nft_masq answers 需要处理 and exits 1 with its row.
import { probeContainerNetwork, dockerApi } from '../container-network.ts';

const socket = process.argv[2] ?? '/var/run/docker.sock';
const prefix = process.argv[3] ?? 'pf-e2e-netprobe-';
const call = dockerApi(socket);

async function left(): Promise<string[]> {
  const names: string[] = [];
  const read = async (path: string) => JSON.parse((await call('GET', path)).body) as Record<string, unknown>[];
  for (const c of await read('/containers/json?all=1')) names.push(...(c.Names as string[]).filter(n => n.slice(1).startsWith(prefix)));
  for (const n of await read('/networks')) if (String(n.Name).startsWith(prefix)) names.push(String(n.Name));
  for (const i of await read('/images/json')) names.push(...((i.RepoTags as string[] | null) ?? []).filter(tag => tag.startsWith(prefix)));
  return names;
}

const began = performance.now();
const first = await probeContainerNetwork({ call, platform: 'linux', signal: new AbortController().signal, prefix });
const firstMs = Math.round(performance.now() - began);
await call('POST', '/networks/create', { Name: `${prefix}leftover`, Driver: 'bridge' });
const planted = await left();
const second = await probeContainerNetwork({ call, platform: 'linux', signal: new AbortController().signal, prefix });
const after = await left();
const report = { first, firstMs, planted, second, after };
process.stdout.write(`${JSON.stringify(report)}\n`);
process.exit(first.status === 'pass' && second.status === 'pass' && planted.length === 1 && after.length === 0 ? 0 : 1);
