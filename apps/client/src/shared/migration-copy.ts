// Every sentence of the 「数据迁移」 page (renderer/migration/), in one place so the forbidden-word test
// (test/migration-copy.test.ts) reads them all, and the two things the page builds from the host's answer: the prompt
// for the old environment's AI and where on this host the package goes. Hosts are named through TERM.
import { TERM } from './workstation-copy.ts';

/** The Mac app's own host: the Kiri container whose workspace directory Finder shows under ~/Kiri/ (main/local-data.ts). */
export const LOCAL_CONTAINER = 'polyforge-kiri-workstation';
/** The directory of a workspace the owner drops a package into (workstation/service/import-v02-upload.ts importDirName). */
export const DROP_DIR = 'v02-import';

/** The published export skill (GET /api/import-v02/kit `kit`). */
export type ExportKit = { url: string; sha256: string; size: number };

export const MIGRATION_COPY = {
  title: '数据迁移',
  intro: (workspace: string) => `把旧环境（v0.2.4、裸机 pf 或另一台 v0.3 ${TERM.host}）里的数据迁到这台${TERM.host}的工作空间 ${workspace}：三步。`,
  steps: {
    export: '① 在旧环境里导出',
    drop: '② 把数据包拷到这台主机',
    import: '③ 导入',
  },
  export: {
    lead: '复制下面这段话，在旧环境里新开一个会话发给 AI（v0.2.4：在 Pi Web 里给要导出的工作空间新建会话；裸机 pf：在要导出的工作空间目录里开会话）。AI 会下载导出 skill、核对 sha256、逐类问你要带哪些数据，最后给出数据包的完整路径。',
    copy: '复制提示词',
    copied: '已复制提示词',
    copyFailed: '复制失败，请手动选中复制。',
    reading: '正在读取导出 skill…',
    missing: `这台${TERM.host}没有可发布的导出 skill（从源码运行），无法给出下载地址。`,
    unreadable: (error: string) => `读不到导出 skill：${error}`,
    v03: `另一台 v0.3 ${TERM.host}不用下载：在那台${TERM.host}的工作空间行点「⋯ → 导出」。`,
    keep: '裸机 pf 和 v0.3 上，包放在工作空间的 scratch/raw/ 下，只保留 3 天，请尽快拷走。',
  },
  drop: {
    lead: `把导出的 .tar.gz 拷进这个工作空间的 ${DROP_DIR}/ 目录（没有就新建），一次只放一个包：`,
    mac: `Mac 应用自带的${TERM.local}${TERM.host}（在访达里拷进去）`,
    linux: `Linux ${TERM.host}（安装时的工作空间目录，用 scp 等拷过去）`,
    current: `这台${TERM.host}`,
    copy: '复制路径',
    copied: '已复制路径',
  },
  import: {
    lead: `放好后点「导入」：${TERM.host}核对数据包，新建导入会话并打开，在会话里按 AI 的提问继续。`,
    start: '导入',
    busy: '正在核对数据包…',
    noHarness: '主机上没有可用的 Harness（Pi 或 Claude Code），未能新建对话。',
    opened: (title: string) => `已打开导入会话「${title}」。`,
  },
  failure: {
    network: `连不上${TERM.host}，请检查网络后重试。`,
    unreadable: `${TERM.host}的回答读不懂，请刷新页面后重试。`,
    unknown: (status: number) => `${TERM.host}拒绝了这个操作（HTTP ${status}）。`,
  },
} as const;

/** The prompt for the old environment's AI: where to get the export skill, its sha256, where it goes and the contract. */
export function exportPrompt(kit: ExportKit, contract: string): string {
  return [
    `请把这个旧环境里的一个工作空间导出成 Polyforge v0.3 的迁移包（契约 ${contract}）：`,
    `1. 下载导出 skill：${kit.url}`,
    `2. 核对它的 sha256 应为 ${kit.sha256}；不一致就停下告诉我，不要继续。`,
    '3. 用 tar -xf 解到 skills 目录：Pi 用 ~/.pi/agent/skills/，Claude Code 用 ~/.claude/skills/（应得到 export-v02/SKILL.md 和 export-v02/export-v02.mjs），再删掉下载的文件。',
    '4. 读刚解出的 export-v02/SKILL.md，按它导出要迁移的工作空间：逐类问我要带哪些数据，打包后告诉我数据包（.tar.gz）的完整路径。',
  ].join('\n');
}

/**
 * Where the package goes on this host, one full path for each kind of host: the Mac app's own one (its workspace
 * directory in Finder) and a Linux one (the installer's workspace directory, `hostRoot`; unknown, it is named).
 */
export function dropPaths({ root, hostRoot, workspace }: { root: string; hostRoot: string | null; workspace: string }): { mac: string; linux: string } {
  const prefix = root === '/' ? '/' : `${root}/`;
  const rel = workspace.startsWith(prefix) ? workspace.slice(prefix.length) : workspace.replace(/^\/+/, '');
  return {
    mac: `~/Kiri/${LOCAL_CONTAINER}/workspace/${rel}/${DROP_DIR}/`,
    linux: `${hostRoot ?? '<工作空间目录>'}/${rel}/${DROP_DIR}/`,
  };
}
