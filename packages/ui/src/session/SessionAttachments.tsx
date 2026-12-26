import { useId, useRef, type ReactNode } from 'react';
import type { ImageAttachment } from '@polyforge/contract';
import { AttachmentList } from '../kit/AttachmentList.tsx';
import { checkImageLimits, imageLimits, imageMime, invalidImageText, readBase64 } from '../kit/image-attachments.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import './session-attachments.css';

/** One pending attachment: images travel inline with the prompt, other files are uploaded first. */
export type ComposerAttachment = { name: string; size: number } & (
  | { kind: 'image'; image: ImageAttachment }
  | { kind: 'file'; path: string }
);

const maxAttachments = 8;
const maxAttachmentBytes = 20 * 1024 * 1024;
const maxFileBytes = 10 * 1024 * 1024;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const attachmentLimitText = '每条消息最多 8 个附件，合计不超过 20 MB。';

const isImage = (file: File) => imageTypes.has(file.type);

/** Throw the message to show when adding `files` to `current` would break a limit (uploads are checked only here). */
export function checkAttachmentLimits(current: readonly ComposerAttachment[], files: readonly File[]): void {
  const total = [...current, ...files].reduce((sum, item) => sum + item.size, 0);
  if (current.length + files.length > maxAttachments || total > maxAttachmentBytes) throw new Error(attachmentLimitText);
  const images: { size: number }[] = current.filter(item => item.kind === 'image');
  if (images.length + files.filter(isImage).length > imageLimits.count) throw new Error(imageLimits.text);
  for (const file of files) {
    if (!file.size) throw new Error(`「${file.name || '粘贴的文件'}」是空文件。`);
    if (!isImage(file)) {
      if (file.size > maxFileBytes) throw new Error(`「${file.name}」超过 10 MB。`);
      continue;
    }
    checkImageLimits(images, [file]);
    images.push(file);
  }
}

/** Read images and upload other files in order. Call checkAttachmentLimits() first. */
export async function prepareAttachments(files: readonly File[], upload: (file: File) => Promise<string>): Promise<ComposerAttachment[]> {
  const added: ComposerAttachment[] = [];
  for (const file of files) {
    if (isImage(file)) {
      const data = await readBase64(file);
      const mimeType = imageMime(data);
      if (!mimeType || file.type !== mimeType) throw new Error(invalidImageText);
      added.push({ kind: 'image', name: file.name || '粘贴的图片', size: file.size, image: { type: 'image', mimeType, data } });
    } else added.push({ kind: 'file', name: file.name, size: file.size, path: await upload(file) });
  }
  return added;
}

type Props = {
  value: readonly ComposerAttachment[];
  /** Validate, read and append the chosen files. */
  onAdd(files: File[]): void;
  onRemove(index: number): void;
  disabled?: boolean;
  busy?: boolean;
  /** Rendered above the pending list, such as memory references. */
  children?: ReactNode;
  /** The message textarea and the send/stop actions: the box holds only these (owner 2026-12-03, pi-web ComposerBox). */
  field: ReactNode;
  actions: ReactNode;
  /** The row under the box, after 添加附件: model, Effort, 权限档 and the context use. */
  tools: ReactNode;
};

export function SessionAttachments({ value, onAdd, onRemove, disabled = false, busy = false, children, field, actions, tools }: Props) {
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const full = value.length >= maxAttachments;
  const unavailable = busy || full;
  return <>
    <div className="session-composer-box session-attachments">
      <input ref={input} type="file" multiple hidden disabled={disabled}
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length) onAdd(files);
        }} />
      <span id={hintId} className="session-sr-only">{attachmentLimitText}</span>
      {busy && <p className="session-attachment-reading" role="status">正在添加附件…</p>}
      {children}
      <AttachmentList value={value} label="待发送附件" disabled={disabled} onRemove={index => {
        // Index keys keep focus on the next row's button; the last row hands focus to the picker.
        if (index === value.length - 1) picker.current?.focus();
        onRemove(index);
      }} />
      <div className="session-input-row">
        {field}
        {actions}
      </div>
    </div>
    <div className="session-composer-bar">
      <button ref={picker} className="session-chip session-paperclip" type="button" aria-label="添加附件"
        title={`添加本地文件 · ${attachmentLimitText}`} disabled={disabled} aria-disabled={unavailable || undefined}
        aria-describedby={hintId} onClick={() => { if (!unavailable) input.current?.click(); }}><SessionIcon name="paperclip" /></button>
      {tools}
    </div>
  </>;
}
