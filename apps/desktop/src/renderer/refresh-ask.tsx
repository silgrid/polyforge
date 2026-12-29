import { useState } from 'react';
import { ConfirmDialog } from '@polyforge/ui/kit/components';
import { prepareRefresh, reloadAnyway } from './refresh-check.ts';

export function useRefreshAsk(reload = () => location.reload()) {
  const [losing, setLosing] = useState<readonly string[]>();
  async function askRefresh() {
    const ready = await prepareRefresh();
    if (ready.ok) reload();
    else setLosing(ready.parts);
  }
  return { askRefresh, refreshDialog: losing && <ConfirmDialog title="刷新页面？" message={`还没发出或保存，刷新后会丢：${losing.join('、')}。`} confirmLabel="仍要刷新" danger
    onCancel={() => setLosing(undefined)} onConfirm={() => reloadAnyway(reload)} /> };
}
