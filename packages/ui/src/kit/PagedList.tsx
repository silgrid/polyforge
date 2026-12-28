import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { useAfterOutage } from './after-outage.ts';
import { connectionLost } from './host-login.ts';
import './paged-list.css';

export type ListEndState = 'more' | 'loading' | 'done' | 'error';

export function ListEnd({ state, error, onLoad, noun, count, read }: {
  state: ListEndState; error?: string; onLoad: () => void;
  noun: string;
  count: number;
  read: unknown;
}) {
  const sentinel = useRef<HTMLSpanElement>(null);
  const observer = useRef<IntersectionObserver>(undefined);
  const counted = useRef(count);
  counted.current = count;
  const [seen, setSeen] = useState({ visible: false, count: -1 });
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    const target = sentinel.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(entries => setSeen({ visible: entries[entries.length - 1].isIntersecting, count: counted.current }));
    observer.current = io;
    io.observe(target);
    return () => {
      io.disconnect();
      observer.current = undefined;
    };
  }, []);
  useEffect(() => {
    const target = sentinel.current;
    if (!observer.current || !target) return;
    observer.current.unobserve(target);
    observer.current.observe(target);
  }, [count]);
  const auto = state === 'more' && seen.visible && seen.count === count;
  useEffect(() => { if (auto) load.current(); }, [auto, read]);
  return <div className="list-end" data-state={state}>
    <span ref={sentinel} className="list-end-sentinel" aria-hidden="true" />
    {state === 'more' ? <button type="button" className="list-end-arrow" aria-label={`加载更多${noun}`} title="加载更多" onClick={onLoad}>
      <ArrowIcon />
    </button>
      : state === 'loading' ? <span className="list-end-loading" role="status"><span className="list-end-spinner" aria-hidden="true" />
        <span className="list-end-hidden">正在加载更多{noun}…</span></span>
        : state === 'done' ? <p className="list-end-done">已全部加载</p>
          : <button type="button" className="list-end-error" onClick={onLoad}>
            <span role="alert">{error || `无法加载更多${noun}。`}</span><span className="list-end-retry"><ArrowIcon />点击重试</span>
          </button>}
  </div>;
}

function ArrowIcon() {
  return <svg className="list-end-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 1.8v10.4" strokeDasharray="1.8 1.9" /><path d="M4.2 8.8 8 12.6l3.8-3.8" />
  </svg>;
}

type Page<R> = { rows: R[]; next?: string; unavailable?: string };

type Paged<R, P> = {
  key: string; version: number;
  generation: number;
  basis?: object;
  first?: { value: P; error?: never; cause?: never } | { error: string; cause: unknown; value?: never };
  rows: R[];
  next?: string;
  partials: P[];
  loading?: true;
  error?: string;
  cause?: unknown;
  lost?: true;
};

export function usePagedRead<R, P extends Page<R>>(key: string | undefined,
  read: (key: string, cursor: string | undefined, signal: AbortSignal) => Promise<P>, identity: (row: R) => string,
  basis?: object) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<Paged<R, P>>();
  const pending = useRef<AbortController>(undefined);
  const generation = useRef(0);
  const outage = useAfterOutage();
  const laterOutage = useAfterOutage();
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (key === undefined) return;
    const run = ++generation.current;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    void read(key, undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setState({ key, version, generation: run, basis, first: { value }, rows: dedupe(value.rows, identity),
        next: value.next, partials: value.unavailable !== undefined ? [value] : [] });
    }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setState({ key, version, generation: run, basis, first: { error: errorText(error), cause: error }, rows: [], partials: [] });
    });
    return () => controller.abort();
  }, [key, read, version, basis, outage.again]);
  const current = state && state.key === key && state.version === version ? state : undefined;
  const more = useCallback(() => {
    if (!current?.next || current.loading || !key || current.generation !== generation.current) return;
    const cursor = current.next;
    const run = generation.current;
    const controller = new AbortController();
    pending.current = controller;
    setState({ ...current, loading: true, error: undefined, cause: undefined, lost: undefined });
    void read(key, cursor, controller.signal).then(page => {
      if (controller.signal.aborted || run !== generation.current) return;
      setState(previous => previous && previous.key === key && previous.version === version ? {
        ...previous, loading: undefined, error: undefined, cause: undefined, next: page.next,
        rows: dedupe([...previous.rows, ...page.rows], identity),
        partials: page.unavailable === undefined || previous.partials.some(seen => seen.unavailable === page.unavailable)
          ? previous.partials : [...previous.partials, page],
      } : previous);
    }, error => {
      if (controller.signal.aborted || run !== generation.current) return;
      const lost = connectionLost(error);
      if (lost) laterOutage.lost();
      setState(previous => previous && previous.key === key && previous.version === version
        ? { ...previous, loading: undefined, ...(lost ? { lost: true as const } : { error: errorText(error), cause: error }) } : previous);
    });
  }, [current, key, read, version]);
  useEffect(() => {
    setState(previous => previous?.lost ? { ...previous, lost: undefined } : previous);
  }, [laterOutage.again]);
  const end: ListEndState = current?.loading || current?.lost ? 'loading' : current?.error !== undefined ? 'error' : current?.next ? 'more' : 'done';
  return {
    first: current?.first,
    stale: current !== undefined && current.basis !== basis,
    rows: current?.rows ?? [],
    partials: current?.partials ?? [],
    end, error: current?.error, cause: current?.cause, more,
    retry: () => setVersion(value => value + 1),
  };
}

function dedupe<R>(rows: readonly R[], identity: (row: R) => string): R[] {
  const seen = new Set<string>();
  return rows.filter(row => {
    const id = identity(row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
