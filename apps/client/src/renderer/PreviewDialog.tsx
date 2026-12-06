// 「端口」 (polyforge#286 dev.31 PREVIEW, named 预览 until beta.1): the ports a dev server listens on inside the host, each
// opened in a new tab through the host's /preview/<port>/ (workstation/service/preview.ts, GET /api/preview/ports). The
// rail's 「端口」 at its foot, beside 「设置」 (polyforge#313), opens it, on a phone from the drawer.
import { useCallback, useEffect, useRef, useState } from 'react';
import { hostJson } from './host-login.ts';
import { previewPorts } from './preview-link.ts';
import type { PreviewPort } from './preview-link.ts';
import { Button, Dialog } from './ui/index.ts';
import './preview-dialog.css';

type Read = { ports?: PreviewPort[]; error?: string; loading: boolean };

export function PreviewDialog({ onClose }: { onClose: () => void }) {
  const [read, setRead] = useState<Read>({ loading: true });
  const current = useRef<AbortController>(undefined);
  const load = useCallback(() => {
    current.current?.abort();
    const reading = new AbortController();
    current.current = reading;
    setRead(previous => ({ ...previous, loading: true }));
    hostJson('/api/preview/ports', { signal: reading.signal, timeoutMs: 8_000 }).then(value => {
      if (reading.signal.aborted) return;
      const ports = previewPorts(value);
      setRead(ports ? { ports, loading: false } : { error: '主机返回了无效的端口列表。', loading: false });
    }, (error: unknown) => {
      if (reading.signal.aborted) return;
      setRead({ error: error instanceof Error ? error.message : '无法读取端口列表。', loading: false });
    });
  }, []);
  useEffect(() => {
    load();
    return () => current.current?.abort();
  }, [load]);
  const { ports, error, loading } = read;
  return <Dialog title="端口" onClose={onClose} className="preview-dialog"
    footer={<Button onClick={load} disabled={loading}>{loading ? '正在读取…' : '刷新'}</Button>}>
    <p className="preview-hint muted">主机里正在监听的端口（1024 以上），点开在新标签页打开。开发服务器要以 <code>/preview/端口/</code> 为
      base 启动（例如 <code>vite --base /preview/5173/</code>），页面才能正常加载。</p>
    {error ? <p role="alert" className="preview-error">{error}</p>
      : !ports ? <p role="status" className="muted">正在读取…</p>
      : !ports.length ? <p role="status" className="muted">主机里现在没有可预览的端口。</p>
      : <ul className="preview-ports" aria-label="可预览的端口">{ports.map(row =>
        <li key={row.port}><a href={`/preview/${row.port}/`} target="_blank" rel="noopener noreferrer" aria-label={`打开端口 ${row.port} 的预览`}>
          <strong>{row.port}</strong>
          <span className="preview-port-detail"><span>{row.process ?? '未知进程'}</span>{row.cwd && <small>{row.cwd}</small>}</span>
          <span className="preview-open">打开</span>
        </a></li>)}</ul>}
  </Dialog>;
}
