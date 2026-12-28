// A browser keeps a failed module import failed for the page's life, so only a new page can load the chunk.
import { Component, lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { Button, Dialog, EmptyState } from '@polyforge/ui/kit/components';

class ChunkFailure extends Error {}

export type Standin<P> = (props: P, failed: boolean) => ReactNode;

const standinDelayMs = 200;

function Delayed({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), standinDelayMs);
    return () => clearTimeout(timer);
  }, []);
  return shown ? children : null;
}

class Caught extends Component<{ failure: () => ReactNode; children: ReactNode }, { error?: unknown }> {
  state: { error?: unknown } = {};

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    if (!(error instanceof ChunkFailure)) throw error;
    return this.props.failure();
  }
}

export function lazyView<P extends object>(load: () => Promise<ComponentType<P>>, standin: Standin<P>): ComponentType<P> {
  const View = lazy(() => load().then(view => ({ default: view }), (error: unknown) => {
    throw new ChunkFailure(error instanceof Error ? error.message : String(error), { cause: error });
  }));
  return function LazyView(props: P) {
    return <Caught failure={() => standin(props, true)}>
      <Suspense fallback={<Delayed>{standin(props, false)}</Delayed>}><View {...props} /></Suspense>
    </Caught>;
  };
}

export const loadCopy = {
  loading: (what: string) => `正在加载${what}…`,
  failed: (what: string) => `无法加载${what}`,
  name: (view: string, failed: boolean) => `${view}（${failed ? '无法加载' : '正在加载'}）`,
  why: '网络已断开，或主机刚更新过。请重新加载页面。',
  reload: '重新加载',
};

export function LoadState({ what, failed, className }: { what: string; failed: boolean; className?: string }) {
  return failed
    ? <EmptyState className={className} tone="alert" title={loadCopy.failed(what)}
      actions={<Button size="small" onClick={() => location.reload()}>{loadCopy.reload}</Button>}>{loadCopy.why}</EmptyState>
    : <EmptyState className={className} busy>{loadCopy.loading(what)}</EmptyState>;
}

export function LoadDialog({ view, failed, onClose }: { view: string; failed: boolean; onClose: () => void }) {
  return <Dialog title={failed ? '无法打开' : '正在打开'} onClose={onClose}><LoadState what={view} failed={failed} /></Dialog>;
}
