import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { useAfterOutage } from './after-outage.ts';
import { connectionLost } from './host-login.ts';
import './paged-list.css';

/** `error`: the last page read failed; reading it again is the retry. */
export type ListEndState = 'more' | 'loading' | 'done' | 'error';

/** A sentinel reads the next page once it scrolls into view; the button is for a click. */
export function ListEnd({ state, error, onLoad, noun, count, read }: {
  state: ListEndState; error?: string; onLoad: () => void;
  /** For the arrow's accessible name, e.g. 工单. */
  noun: string;
  /** New rows move the end, so an earlier place is stale. */
  count: number;
  /**
   * The first-page read the rows come from: a new one reads on from an end still in view, which a load asked for during
   * that read could not.
   */
  read: unknown;
}) {
  const sentinel = useRef<HTMLSpanElement>(null);
  const observer = useRef<IntersectionObserver>(undefined);
  const counted = useRef(count);
  counted.current = count;
  // As last reported, and for how many rows.
  const [seen, setSeen] = useState({ visible: false, count: -1 });
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    const target = sentinel.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    // An observer without a root clips by every scrolling ancestor: the list's own column or the page.
    const io = new IntersectionObserver(entries => setSeen({ visible: entries[entries.length - 1].isIntersecting, count: counted.current }));
    observer.current = io;
    io.observe(target);
    return () => {
      io.disconnect();
      observer.current = undefined;
    };
  }, []);
  // Observing again reports where the end is once the new rows are laid out.
  useEffect(() => {
    const target = sentinel.current;
    if (!observer.current || !target) return;
    observer.current.unobserve(target);
    observer.current.observe(target);
  }, [count]);
  // Again after a page that left the end in view, as in a short list; a failure waits for a click.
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

/**
 * `next`: the cursor of the page after it, none at the end. `unavailable`: part of it could not be read; its rows are
 * the rest.
 */
type Page<R> = { rows: R[]; next?: string; unavailable?: string };

type Paged<R, P> = {
  key: string; version: number;
  /** A later page continues only the latest first-page read. */
  generation: number;
  basis?: object;
  /** Its rows are `rows`' start. */
  first?: { value: P; error?: never; cause?: never } | { error: string; cause: unknown; value?: never };
  rows: R[];
  next?: string;
  /** The pages, the first included, that named something they could not read (one per distinct `unavailable`). */
  partials: P[];
  loading?: true;
  /** Why the last later page could not be read; reading it again retries. */
  error?: string;
  cause?: unknown;
  /** The last later page got no answer: the end waits for the connection, then reads it again. */
  lost?: true;
};

/**
 * `key` is the path the reads share; without it nothing is read. A row shown before keeps its place. A later page that
 * fails leaves the rows and the cursor as they were, so `more()` reads it again.
 */
export function usePagedRead<R, P extends Page<R>>(key: string | undefined,
  read: (key: string, cursor: string | undefined, signal: AbortSignal) => Promise<P>, identity: (row: R) => string,
  /** A new object reads the first page again (e.g. the scope was read again), the key unchanged. */
  basis?: object) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<Paged<R, P>>();
  const pending = useRef<AbortController>(undefined);
  /** A later page read for an earlier first page is dropped. */
  const generation = useRef(0);
  // A read that got no answer goes again once the connection is back.
  const outage = useAfterOutage();
  // Its own for a later page: the rows read so far stay, and only that page is read again.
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
    // While the first page is read again, the rows on screen are the old read's: their cursor waits.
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
  // The end is `more` again, and reads on by itself while in view.
  useEffect(() => {
    setState(previous => previous?.lost ? { ...previous, lost: undefined } : previous);
  }, [laterOutage.again]);
  const end: ListEndState = current?.loading || current?.lost ? 'loading' : current?.error !== undefined ? 'error' : current?.next ? 'more' : 'done';
  return {
    /** Undefined while it reads. */
    first: current?.first,
    /** The first page is being read again for a new `basis`. */
    stale: current !== undefined && current.basis !== basis,
    rows: current?.rows ?? [],
    /** What these pages name stays missing from the pages after them. */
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
