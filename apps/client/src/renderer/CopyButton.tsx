import { useEffect, useState } from 'react';
import { copyText } from './clipboard.ts';
import { SessionIcon } from './SessionIcon.tsx';

const copiedMs = 1_500;

/**
 * 复制 for a message or a code block: reads 已复制 for 1.5 s after it copied `text`. A copy the browser refused reads
 * 复制失败 there, or goes to `onFailed` when given (a message's 复制 says so in a toast).
 */
export function CopyButton({ text, title, className, onFailed }: { text: string; title: string; className: string; onFailed?: () => void }) {
  const [state, setState] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => setState(undefined), copiedMs);
    return () => clearTimeout(timer);
  }, [state]);
  return <button type="button" className={className} title={title} data-copied={state === 'copied' || undefined}
    onClick={() => copyText(text).then(() => setState('copied'), () => onFailed ? onFailed() : setState('failed'))}>
    <SessionIcon name={state === 'copied' ? 'check' : 'copy'} />{state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
  </button>;
}
