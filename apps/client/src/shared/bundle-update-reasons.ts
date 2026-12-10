// Why a host kept its version, by the reason the Bundle runtime (workstation/launcher, stage 1's upgrade) reported. Only
// these fixed sentences reach a page: the reason itself is subprocess output. `subject` names the host updated: 本机 for
// the Mac's own host (main/local-workstation.ts), 主机 for a host the page updates through its own route
// (renderer/settings/host-update-client.ts).
import { holdsText } from './maintenance-holds.ts';

type UpdateSubject = '本机' | '主机';

const busy = '主机正忙（有终端或会话在运行，或正在安装）。请关闭终端或等它们结束后重试。';
const notMaintained = '主机未能进入维护状态，请稍后重试。';
const notDownloaded = '无法下载或验证更新，请检查网络后重试。';
const refusals: Record<string, string> = {
  'maintenance-busy': busy,
  // A running work item holds the upgrade until it ends or its pause has settled (launcher components.mjs idleStatus).
  'daemon-busy': 'pf 还有任务在运行。请等任务结束，或先暂停工单（pf pause）并等暂停完成，再重试。',
  'operation-in-progress': '主机正在进行另一次更新或重启，请稍后重试。',
  'components-not-ready': '主机服务尚未就绪，请稍后重试。',
  'channel-version-changed': '更新频道的版本刚刚变化，请重新检查更新。',
  'maintenance-auth-failed': notMaintained,
  'maintenance-unconfirmed': notMaintained,
  'daemon-idle-unconfirmed': '无法确认 pf 是否空闲，请稍后重试。',
  'daemon-unconfirmed': notMaintained,
  'daemon-changed': notMaintained,
  'channel-invalid': notDownloaded,
  'channel-unavailable': notDownloaded,
  'manifest-invalid': notDownloaded,
  'signature-invalid': notDownloaded,
  'archive-download-failed': notDownloaded,
  'archive-size-mismatch': notDownloaded,
  'archive-digest-mismatch': notDownloaded,
  'archive-layout-invalid': notDownloaded,
  'download-space': '状态卷剩余空间不够下载这个版本。请清理主机磁盘后重试（健康检查里能看到剩余空间）。',
  // The built-in AIHub's snapshot before the switch (stage 1 upgrade, launcher/supervise.mjs): nothing was drained or changed yet.
  'aihub-snapshot-space': '磁盘剩余空间不够为内置 AIHub 拍升级前快照。请清理主机磁盘，或在 设置 › AIHub 清空内置 AIHub 的隔离区后重试。',
  'aihub-snapshot-failed': '未能为内置 AIHub 拍升级前快照，数据未改动。请稍后重试；仍失败时查看主机日志。',
  'upgrade-operation-failed': '更新过程出错。请稍后重试；仍失败时查看主机日志。',
  // The built-in AIHub's restore from the last update is unfinished; the bootstrap that runs the update did not answer.
  'aihub-restore-required': '内置 AIHub 上次更新的恢复还没完成。请先在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复，或重启主机让它重试，再更新。',
  'supervisor-unavailable': '无法连接主机的引导程序，请稍后重试。',
  // M's stage 1 (workstation/launcher): a switch already requested, the downloaded release's tree or layout wrong, the
  // switch record not writable.
  'transition-pending': '主机已有一次更新或回退在进行，请稍后重试。',
  'transition-exists': '主机已有一次更新或回退在进行，请稍后重试。',
  'release-tree-mismatch': notDownloaded,
  'release-layout-invalid': notDownloaded,
  'state-write-failed': '主机无法写入更新记录（磁盘已满或只读），请检查主机磁盘后重试。',
  // M's stage 1 (launcher/supervise.mjs): the release needs a newer base image than this host's (settings `blocked`).
  'base-required': '新版本需要更新的主机镜像，不能在应用内更新。Mac 本机请安装新版 Polyforge 应用，Linux 主机请用新的主机安装包运行 install-workstation.sh --upgrade。',
};

// Why an update was rolled back (stage 1 upgrade's {status: 'rolled-back', reason}): the sentence follows
// 「已恢复更新前的版本。」. Except for aihub-restore-required, the built-in AIHub's data is as it was before the update.
const hubRestored = '数据已恢复到更新前';
const releaseInvalid = '新版本未通过签名或完整性校验，没有切换。';
const rollbacks: Record<string, string> = {
  'component-health-failed': '新版本的主机服务未通过健康检查。',
  'upgrade-operation-failed': '切换到新版本时出错；请稍后重试，仍失败时查看主机日志。',
  'aihub-integrity-failed': '内置 AIHub 的数据库未通过完整性检查，数据未改动；请在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复后再更新。',
  'aihub-restore-required': '内置 AIHub 未能恢复升级前的快照，已保持停止，数据保留未动；请在 设置 › AIHub 内置 AIHub 的「危险操作」里从快照恢复。',
  'aihub-snapshot-failed': '未能为内置 AIHub 拍升级前快照，数据未改动。',
  'aihub-snapshot-space': '磁盘剩余空间不够为内置 AIHub 拍快照，数据未改动；请清理主机磁盘，或在 设置 › AIHub 清空隔离区后重试。',
  'aihub-schema-newer': `内置 AIHub 的数据比新版本的程序还新，新版本拒绝启动它，${hubRestored}。`,
  'aihub-schema-pending': `新版本的内置 AIHub 发现数据还有未执行的升级步骤，拒绝启动，${hubRestored}。`,
  'aihub-migrate-failed': `新版本未能升级内置 AIHub 的数据，${hubRestored}；请查看主机日志。`,
  'aihub-identity-failed': `新版本未能为内置 AIHub 建立管理员身份，${hubRestored}。`,
  'aihub-start-failed': `新版本的内置 AIHub 未能启动，${hubRestored}；请查看主机日志。`,
  'aihub-not-ready': `新版本的内置 AIHub 没有及时就绪，${hubRestored}；请稍后重试。`,
  'aihub-default-cell-taken': '默认连接已指向另一个 AIHub，内置 AIHub 无法启动；请先把它改成命名 AIHub，或停止内置 AIHub 后再更新。',
  // M's stage 0 (workstation/boot, CONTRACT §I1): the candidate's trial failed without a reason of its own, or stage 0
  // refused the candidate before it ever started (the release ran on unchanged).
  'trial-exit': '新版本启动后很快就退出了。',
  'trial-watchdog': '新版本启动后没有响应。',
  'trial-timeout': '新版本没有在限定时间内完成启动。',
  'trial-interrupted': '新版本的试运行被中断了（主机重启或断电）。',
  'version-not-newer': '下载的版本并不比当前版本新，没有切换。',
  'release-signature-invalid': releaseInvalid,
  'release-manifest-invalid': releaseInvalid,
  'release-tree-mismatch': releaseInvalid,
  'release-layout-invalid': releaseInvalid,
  'release-unsigned': releaseInvalid,
  'release-missing': '新版本的文件不完整，没有切换。',
  'base-too-old': '新版本需要更新的主机镜像，没有切换。Mac 本机请安装新版 Polyforge 应用，Linux 主机请用新的主机安装包运行 install-workstation.sh --upgrade。',
  'state-write-failed': '主机无法写入切换记录（磁盘已满或只读），没有切换；请检查主机磁盘。',
};

/**
 * The built-in AIHub's own reasons (stage 1 `aihub start|stop|restore|delete|purge`, a failed hub's status and its
 * notice, host-aihub.ts): a start, stop, restore, delete, purge, failure or remark.
 */
const aihubReasons: Record<string, string> = {
  'aihub-busy': '内置 AIHub 还有待办或运行中的工单，停止会打断它们。请等它们结束后再停止。',
  'aihub-default-cell-taken': '默认连接已指向另一个 AIHub，请先把它改成命名 AIHub，再启动内置 AIHub。',
  'aihub-schema-newer': '内置 AIHub 的数据比当前程序新（来自更高版本），为保护数据拒绝启动。请更新主机后再启动。',
  'aihub-schema-pending': '内置 AIHub 的数据还有未执行的升级步骤，拒绝启动。请重新启动内置 AIHub，让主机先完成升级。',
  'aihub-migrate-failed': '内置 AIHub 的数据升级失败，已恢复到升级前的快照。请查看日志后重试。',
  'aihub-identity-failed': '未能为内置 AIHub 建立管理员身份。请查看日志后重试。',
  'aihub-start-failed': '内置 AIHub 未能启动。请查看下方日志后重试。',
  'aihub-not-ready': '内置 AIHub 启动较慢，仍在后台启动，请稍候。',
  'aihub-snapshot-space': '磁盘剩余空间不够为内置 AIHub 拍快照或从快照恢复。请清理主机磁盘，或清空本页的隔离区后重试。',
  'aihub-snapshot-failed': '未能为内置 AIHub 拍快照，数据未改动。请稍后重试。',
  // dev.31: also the check after a hub that did not stop cleanly (`pf aihub check`), which holds the hub.
  'aihub-integrity-failed': '内置 AIHub 上次没有正常停止，或数据库未通过完整性检查；已保持停止，数据未改动。可在本页「危险操作」里从快照恢复，快照之后写入的内容会进隔离区。',
  'aihub-restore-required': '内置 AIHub 的快照恢复没有完成，已保持停止，数据保留未动。请在本页「危险操作」里再从快照恢复一次。',
  'aihub-snapshot-newer': '这份快照来自更高版本，当前程序读不了它；数据未改动。请选另一份快照。',
  'aihub-restore-failed': '未能从快照恢复内置 AIHub，数据未改动。请查看主机日志后重试。',
  'aihub-key-rejected': '内置 AIHub 拒绝了此主机保存的密钥，自动重新签发 3 次后仍被拒绝。请停止后再启动内置 AIHub 重试。',
  'aihub-identity-mismatch': '内置 AIHub 的数据里管理员与此主机记录的不同，为保护绑定拒绝启动。请从快照恢复，或删除数据后重建。',
  'aihub-quarantine-invalid': '隔离区里没有这些条目，或它们正在使用。请刷新后重新选择。',
  'aihub-delete-unfinished': '内置 AIHub 的数据删除没有做完，已保持停止；已挪走的部分在隔离区。再次启动时会先把删除做完，仍失败时请按主机文档处理。',
  // A remark on the last start, not a failure (the status `notice`).
  'aihub-check-timeout': '上次非正常停止后的数据库检查超过 10 分钟未完成，已照常启动。',
  // pf from G 50c1d190: a restore was killed midway; stage 1 finishes it from its journal on the next start.
  'aihub-restore-interrupted': '内置 AIHub 上次的快照恢复被中断，主机会在下次启动时接着完成。请重启主机后再试。',
  'aihub-snapshot-invalid': '没有这份快照，或它不完整。请从快照列表中重新选择。',
  'daemon-idle-unconfirmed': '无法确认内置 AIHub 上是否还有工单在运行，请稍后再试。',
  'restart-required': '主机的上一次更新还没有恢复完成，请重启主机后再试。',
  'operation-in-progress': '主机正在进行另一项启停或更新，请稍后再试。',
  'operation-failed': '内置 AIHub 操作出错，请查看下方日志后重试。',
  // Both this Mac's host (its image comes with the Mac app) and a remote one (its image comes with the installer).
  'invalid-command': '主机镜像版本过旧，不认识这项操作。请更新主机镜像后重试。',
  'supervisor-stopping': '主机正在停止，请稍后再试。',
  'supervisor-response-invalid': '主机的引导程序回答无效，请稍后刷新。',
  'bundle-operation-unavailable': '无法运行主机的引导程序，请稍后刷新。',
  'not-supervised': '此主机不由 Bundle 引导程序运行，不能在应用内启停内置 AIHub。',
  // A dev.22–24 launcher without the built-in AIHub (workstation/service/host-aihub.ts: supported false, this reason).
  'launcher-outdated': '主机镜像太旧，不支持内置 AIHub。请先更新主机镜像：Mac 本机安装新版 Polyforge 应用，Linux 主机用新的主机安装包运行 install-workstation.sh --upgrade。',
  'supervisor-unavailable': '无法连接主机的引导程序，请稍后刷新。',
  'supervisor-timeout': '主机的引导程序没有及时回应，请稍后刷新。',
};

/**
 * The sentence for a built-in AIHub `reason`; an unknown code gets a general sentence with the code. With the counts
 * of an `aihub-busy` refusal they are named.
 */
export function aihubReason(reason: string, counts?: { running?: number; pending?: number }, action?: string): string {
  if (reason === 'aihub-busy' && (counts?.running !== undefined || counts?.pending !== undefined)) {
    // What the refused action would interrupt: a stop, a restore or a delete.
    const verb = action === 'restore' ? '恢复' : action === 'delete' ? '删除数据' : '停止';
    return `内置 AIHub 还有 ${counts.running ?? 0} 个运行中、${counts.pending ?? 0} 个待办的工单，${verb}会打断它们。请等它们结束后再${verb}。`;
  }
  return Object.hasOwn(aihubReasons, reason) ? aihubReasons[reason] : `内置 AIHub 操作未完成（${reason}）。`;
}

/** What a rolled-back update adds for its reason (component health, the built-in AIHub); undefined for any other. */
export function rollbackReason(reason: unknown): string | undefined {
  return typeof reason === 'string' && Object.hasOwn(rollbacks, reason) ? rollbacks[reason] : undefined;
}

/**
 * The sentence for a declined update's `reason`, e.g. 「本机未更新：主机正忙…」; undefined for a reason without one. A
 * maintenance-busy `detail` names what held the host instead of the general sentence.
 */
export function updateRefusal(reason: unknown, subject: UpdateSubject, detail?: unknown): string | undefined {
  const holds = reason === 'maintenance-busy' ? holdsText(detail) : undefined;
  if (holds) return `${subject}未更新：主机正忙：${holds}。请等它们结束后重试；「调试」面板里可以看到它们现在的状态。`;
  return typeof reason === 'string' && Object.hasOwn(refusals, reason) ? `${subject}未更新：${refusals[reason]}` : undefined;
}
