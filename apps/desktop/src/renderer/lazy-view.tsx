// Views fetched when first shown: each a chunk of its own. A stand-in is named apart from its view (设置（正在加载）), so a view
// found by its name is the view itself. A chunk that cannot be fetched (the network is down, or the updated host does not
// have this page's chunks) shows a failure with 「重新加载」: a browser keeps a failed module import failed for the page's life
// (Chromium does not fetch it again), so only a new page can load it.
import { Component, lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { Button, Dialog, EmptyState } from '@polyforge/ui/kit/components';

/** The view's chunk could not be fetched or run; any other error passes on. */
class ChunkFailure extends Error {}

/** `failed`: the chunk could not be loaded; else it is still on its way. */
export type Standin<P> = (props: P, failed: boolean) => ReactNode;

/** How long a loading chunk shows nothing before its stand-in: one read from the host's disk or cache shows none. */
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
    // A view's own render error goes on to the boundary above, as for a view that is not split off.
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
  /** A stand-in's accessible name. */
  name: (view: string, failed: boolean) => `${view}（${failed ? '无法加载' : '正在加载'}）`,
  why: '网络已断开，或主机刚更新过。请重新加载页面。',
  reload: '重新加载',
};

export function LoadState({ what, failed, className }: { what: string; failed: boolean; className?: string }) {
  return failed
    ? <EmptyState className={className} tone="alert" title={loadCopy.failed(what)}
      actions={<Button size="small" onClick={() => location.reload()}>{loadCopy.reload}</Button>}>{loadCopy.why}</EmptyState>
    : <EmptyState className={className}>{loadCopy.loading(what)}</EmptyState>;
}

/** Titled 「正在打开」 or 「无法打开」, so its name never holds the view's. */
export function LoadDialog({ view, failed, onClose }: { view: string; failed: boolean; onClose: () => void }) {
  return <Dialog title={failed ? '无法打开' : '正在打开'} onClose={onClose}><LoadState what={view} failed={failed} /></Dialog>;
}
