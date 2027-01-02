import { useEffect, useRef, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { errorText } from '@polyforge/contract';
import { ErrorDetail, toast, useClosed } from '../ui/index.ts';
import type { HeldTexts } from './held-texts.ts';

const typingRest = 500;
const unwritten = (error: unknown) => `保存失败：${errorText(error)}`;

export type DraftWrites = ReturnType<typeof useDraftWrites>;
export type DraftEditing = Pick<ReturnType<typeof useDraftEditing>, 'unsaved' | 'flush' | 'writesDone'>;

export function useDraftWrites(name: string) {
  const closed = useClosed();
  const latest = useRef(name);
  latest.current = name;
  const last = useRef<Promise<unknown>>(Promise.resolve());

  function fail(error: unknown): never {
    if (closed.current) toast(`「${latest.current}」${unwritten(error)}`, { tone: 'error' });
    throw error;
  }
  function send(write: () => Promise<unknown>) {
    const sent = last.current.then(write).catch(fail);
    last.current = sent.catch(() => undefined);
    return sent;
  }
  return { send, fail, settled: () => last.current };
}

export function useDraftEditing<Draft extends { id: string; untouched?: true }, Field extends string>({ draft, texts, writes, writeText }: {
  draft: Draft; texts: HeldTexts<Draft, Field>; writes: DraftWrites; writeText: (field: Field, text: string) => Promise<unknown>;
}) {
  const { id } = draft;
  const { textOf, unsaved } = texts.useDraft(draft);
  const [failed, setFailed] = useState<{ field: Field; text: string }>();
  const flushing = useRef<Promise<boolean>>(undefined);
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flush = () => flushing.current ??= writeAll().finally(() => { flushing.current = undefined; });
  async function writeOne(field: Field, text: string) {
    try { await writeText(field, text); }
    catch (error) {
      setFailed({ field, text: unwritten(error) });
      throw error;
    }
  }
  async function writeAll() {
    clearTimeout(rest.current);
    try { await texts.writeAll(id, writeOne); }
    catch { return false; }
    await writes.settled();
    setFailed(undefined);
    return true;
  }
  async function writesDone() {
    await flushing.current;
    await writes.settled();
  }
  useEffect(() => () => { void flush(); }, []);

  const field = (name: Field, label: string) => ({
    className: 'pf-inline-input', 'aria-label': label, spellCheck: false, value: textOf(name), onBlur: () => void flush(),
    onChange: (event: { target: { value: string } }) => texts.hold(draft, name, event.target.value),
  });
  const error = (name: Field) => unsaved && failed?.field === name && (
    <ErrorDetail className="desktop-form-error">{failed.text}</ErrorDetail>
  );
  const input = (name: Field, label: string, more: InputHTMLAttributes<HTMLInputElement>) => <>
    <input {...field(name, label)} {...more} autoComplete="off" onKeyDown={({ key, keyCode, nativeEvent }) => {
      if (nativeEvent.isComposing || keyCode === 229) return;
      if (key === 'Enter') void flush();
      if (key === 'Escape') texts.takeBack(id, name);
    }} />
    {error(name)}
  </>;
  const longText = (
    name: Field, label: string, placeholder?: string, more?: { className?: string; rows?: number; maxLength?: number },
  ) => <>
    <textarea {...field(name, label)} className={more?.className ?? 'pf-inline-input agents-prompt'}
      rows={more?.rows} maxLength={more?.maxLength}
      placeholder={placeholder} onChange={event => {
        texts.hold(draft, name, event.target.value);
        clearTimeout(rest.current);
        rest.current = setTimeout(() => void flush(), typingRest);
      }} />
    {error(name)}
  </>;

  return { textOf, unsaved, flush, writesDone, field, error, input, longText };
}
