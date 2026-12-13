// Views fetched when first shown (BUNDLESPLIT, dev.30): a page, panel or dialog the first screen does not show is a
// chunk of its own, which the browser fetches the first time it renders (React.lazy over a dynamic import; the build
// names the chunk by its content hash, under assets/ like the main script). Until it is there, the view's stand-in says
// 「正在加载…」 in its place, from `standinDelayMs` on: a chunk there sooner shows no stand-in at all. A stand-in is
// named apart from its view (设置（正在加载）), so a view found by its name is the view itself. A chunk that cannot be fetched (the network is down, or the host was updated and no
// longer has this page's chunks) shows a failure with 「重新加载」: a browser keeps a failed module import failed for
// the page's life (Chromium does not fetch it again), so only a new page can load it.
import { Component, lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { Button, Dialog, EmptyState } from '@polyforge/ui/kit/components';

/** The view's chunk could not be fetched or run: what the stand-in reports. Any other error passes on. */
class ChunkFailure extends Error {}

/** What a view shows while its chunk loads (`failed` false) or once it failed (true), given the view's props. */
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
    // A view's own render error goes on to the boundary above, as it did before the view was split off.
    if (!(error instanceof ChunkFailure)) throw error;
    return this.props.failure();
  }
}

/** The component `load` resolves to, fetched when it first renders; `standin` shows meanwhile, and on a failure. */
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

/** A stand-in's words: what it is loading, and a failure's title, sentence and action (a new page: location.reload). */
export const loadCopy = {
  loading: (what: string) => `正在加载${what}…`,
  failed: (what: string) => `无法加载${what}`,
  /** A stand-in's accessible name: its view's, and its state. */
  name: (view: string, failed: boolean) => `${view}（${failed ? '无法加载' : '正在加载'}）`,
  why: '网络已断开，或主机刚更新过。请重新加载页面。',
  reload: '重新加载',
};

/** The stand-in in a page or a panel: 「正在加载工单…」, or the failure and 「重新加载」. */
export function LoadState({ what, failed, className }: { what: string; failed: boolean; className?: string }) {
  return failed
    ? <EmptyState className={className} tone="alert" title={loadCopy.failed(what)}
      actions={<Button size="small" onClick={() => location.reload()}>{loadCopy.reload}</Button>}>{loadCopy.why}</EmptyState>
    : <EmptyState className={className}>{loadCopy.loading(what)}</EmptyState>;
}

/**
 * A dialog's stand-in: a dialog titled 「正在打开」 (「无法打开」 once failed), so its name never holds the view's, its ×
 * closing it, the load state of `view` inside.
 */
export function LoadDialog({ view, failed, onClose }: { view: string; failed: boolean; onClose: () => void }) {
  return <Dialog title={failed ? '无法打开' : '正在打开'} onClose={onClose}><LoadState what={view} failed={failed} /></Dialog>;
}
