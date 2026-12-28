import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { NativeDesktop } from './remote-install-native.ts';

/** What the app asks before an operation changes a host over SSH. */
export function nativeConfirm(show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>): Pick<NativeDesktop, 'confirm' | 'confirmRequest'> {
  return {
    async confirm(target, input) {
      const where = `${target.user}@${target.host}:${target.port}`;
      if (input.kind === 'uninstall') {
        const { response } = await show({ type: 'warning', message: `卸载 ${where} 上的原生主机 ${input.version}${input.deleteData ? '并删除数据' : ''}？`,
          detail: input.deleteData ? '将停用并删除主机服务和安装文件，最后永久删除主机状态和 AIHub 数据（含快照与隔离区）；工作空间和主机列表条目保留。'
            : '将停用并删除主机服务和安装文件；状态、AIHub 数据、工作空间和主机列表条目都保留。',
          buttons: ['返回', input.deleteData ? '卸载并删除数据' : '卸载并保留数据'], defaultId: 0, cancelId: 0 });
        return response === 1;
      }
      if (input.kind === 'aihub-restore' || input.kind === 'aihub-delete' || input.kind === 'aihub-clear') {
        const [action, detail] = input.kind === 'aihub-restore' ? ['从快照恢复 AIHub', `将暂停主机并停 AIHub，用快照 ${input.snapshot} 替换当前库；当前库移入隔离区。`]
          : input.kind === 'aihub-delete' ? ['删除 AIHub 数据', '将暂停主机并停 AIHub，把当前库和全部快照移入隔离区，再建同一管理员的空库（重新签发密钥）。']
          : ['清空隔离区', '将永久删除 AIHub 隔离区里的全部内容，无法恢复；当前库和快照不变。'];
        const { response } = await show({ type: 'warning', message: `在 ${where}（${input.version}）${action}？`, detail,
          buttons: ['返回', action], defaultId: 0, cancelId: 0 });
        return response === 1;
      }
      const rollback = input.kind === 'rollback';
      const action = rollback ? '回滚' : input.kind === 'install' ? '安装' : '升级';
      const detail = rollback ? `若旧版不能读取现有数据，将恢复快照 ${input.previous.snapshot}，之后写入的数据会移入隔离区。`
        : `这是已验证签名的频道版本。${input.kind === 'install' ? (target.user === 'root' ? '初次安装以 root 运行主机。' : '') : '升级会暂停并重启主机服务。'}`;
      const { response } = await show({ type: 'warning', message: `在 ${target.user}@${target.host}:${target.port} ${action}到 ${rollback ? input.previous.version : input.version}？`,
        detail, buttons: ['取消', action], defaultId: 0, cancelId: 0 });
      return response === 1;
    },
    async confirmRequest(target, request, operation, other) {
      // Ending another client's operation (the busy card) says whose operation it is.
      if (request === 'cancel' && other) {
        const copy = WORKSTATION_COPY.busy;
        const kind = copy.kind[other.kind as keyof typeof copy.kind] ?? other.kind;
        const { response } = await show({ type: 'warning',
          message: `向 ${target.user}@${target.host}:${target.port} ${copy.stopConfirmTitle}`,
          detail: `${copy.stopConfirmBody(kind, other.client)}\n操作 ${operation.id}（第 ${operation.attempt} 次尝试）。`,
          buttons: ['返回', copy.stopRequest], defaultId: 0, cancelId: 0 });
        return response === 1;
      }
      const action = request === 'force' ? '强制继续' : '取消主机操作';
      const impact = request === 'force' ? '不再等待主机空闲；正在运行的工作可能中断。' : '仅在主机仍处于本次等待窗口时接受取消。';
      const { response } = await show({ type: 'warning', message: `向 ${target.user}@${target.host}:${target.port} 请求${action}？`,
        detail: `操作 ${operation.id}（第 ${operation.attempt} 次尝试）。${impact}`,
        buttons: ['返回', action], defaultId: 0, cancelId: 0 });
      return response === 1;
    },
  };
}
