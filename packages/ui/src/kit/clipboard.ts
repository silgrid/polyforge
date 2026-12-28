/**
 * navigator.clipboard exists only in a secure context, and a host page served over plain HTTP on another address than
 * loopback is none; where it exists it can still refuse (a Mac app's host sessions refuse every permission request).
 * Then a hidden textarea and document.execCommand('copy'), which needs no permission, copy it. The textarea goes into
 * the open modal dialog when the focus is in one: the rest of the page is inert then.
 */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      return await navigator.clipboard.writeText(text);
    } catch {
      // Refused: the textarea below copies it.
    }
  }
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.setAttribute('aria-hidden', 'true');
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0';
  (focused?.closest('dialog[open]') ?? document.body).append(area);
  try {
    area.focus();
    area.select();
    if (!document.execCommand('copy')) throw new Error('The browser refused to copy.');
  } finally {
    area.remove();
    focused?.focus();
  }
}
