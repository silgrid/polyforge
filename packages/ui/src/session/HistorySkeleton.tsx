import { useEffect, useState } from 'react';

// Most histories have shown by then.
const slowAfterSeconds = 2;

export function HistorySkeleton() {
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(timer);
  }, []);
  return <div className="history-skeleton" role="status" aria-busy="true">
    <span className="session-sr-only">正在读取历史…</span>
    <div className="history-skeleton-user" aria-hidden="true"><span /></div>
    <div className="history-skeleton-reply" aria-hidden="true"><span /><span /><span /></div>
    <div className="history-skeleton-tool" aria-hidden="true"><span /></div>
    <div className="history-skeleton-reply" aria-hidden="true"><span /><span /></div>
    {waited >= slowAfterSeconds && <p className="history-note history-skeleton-slow">
      仍在读取历史，已等待 {waited} 秒；会话很长或网络较慢时会久一些。</p>}
  </div>;
}

/** Without `reason` the connection is down, which the connection bar says; the read goes again once it is back. */
export function HistoryFailure({ reason, onRetry }: { reason: string; onRetry: () => void }) {
  return <div className="history-failure" role="alert">
    <p>{reason ? `读取历史失败：${reason}` : '连接恢复后会自动重新读取历史。'}</p>
    <button type="button" className="session-plain" onClick={onRetry}>重试</button>
  </div>;
}
