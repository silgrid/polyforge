import { useId, useRef, type ReactNode } from 'react';
import type { ImageAttachment } from '../shared/contract.ts';
import { SessionIcon } from './SessionIcon.tsx';
import './session-attachments.css';

/** One pending attachment: images travel inline with the prompt, other files are uploaded first. */
export type ComposerAttachment = { name: string; size: number } & (
  | { kind: 'image'; image: ImageAttachment }
  | { kind: 'file'; path: string }
);

const maxAttachments = 8;
const maxAttachmentBytes = 20 * 1024 * 1024;
// The workstation accepts at most these inline images per prompt (workstation/service/images.ts).
const maxImages = 4;
const maxImageBytes = 2 * 1024 * 1024;
const maxImageTotalBytes = 4 * 1024 * 1024;
const maxFileBytes = 10 * 1024 * 1024;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const attachmentLimitText = '每条消息最多 8 个附件，合计不超过 20 MB。';
const imageLimitText = '最多发送 4 张图片，单张不超过 2 MiB，合计不超过 4 MiB。';
const invalidImage = '图片无效，请选择 PNG、JPEG、GIF 或 WebP。';
const readFailed = '无法读取图片，请重试。';
const filesUnavailable = '当前连接只能附加图片。其他文件请在工作站浏览器页面上传。';

const isImage = (file: File) => imageTypes.has(file.type);

/** Capture clipboard files synchronously in the composer paste event. */
export function pastedFiles(clipboard: DataTransfer): File[] {
  const files = Array.from(clipboard.files);
  if (files.length) return files;
  return Array.from(clipboard.items, item => item.kind === 'file' ? item.getAsFile() : null).filter(file => file !== null);
}

function describeSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Throw the message to show when adding `files` to `current` would break a limit. */
export function checkAttachmentLimits(current: readonly ComposerAttachment[], files: readonly File[], uploads: boolean): void {
  const total = [...current, ...files].reduce((sum, item) => sum + item.size, 0);
  if (current.length + files.length > maxAttachments || total > maxAttachmentBytes) throw new Error(attachmentLimitText);
  const images = current.filter(item => item.kind === 'image');
  const added = files.filter(isImage);
  let imageBytes = images.reduce((sum, item) => sum + item.size, 0);
  if (images.length + added.length > maxImages) throw new Error(imageLimitText);
  for (const file of files) {
    if (!file.size) throw new Error(`「${file.name || '粘贴的文件'}」是空文件。`);
    if (!isImage(file)) {
      if (!uploads) throw new Error(filesUnavailable);
      if (file.size > maxFileBytes) throw new Error(`「${file.name}」超过 10 MiB。`);
      continue;
    }
    imageBytes += file.size;
    if (file.size > maxImageBytes || imageBytes > maxImageTotalBytes) throw new Error(imageLimitText);
  }
}

function imageMime(data: string): ImageAttachment['mimeType'] | undefined {
  // Twelve decoded bytes cover all the signatures checked by the workstation.
  const header = atob(data.slice(0, 16));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp';
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = () => reject(new Error(readFailed));
    reader.onerror = reader.onabort = fail;
    reader.onload = () => {
      const url = reader.result;
      if (typeof url !== 'string') return fail();
      const comma = url.indexOf(',');
      if (comma < 0 || !url.slice(0, comma).endsWith(';base64')) return fail();
      resolve(url.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Read images and upload other files in order. Call checkAttachmentLimits() first. */
export async function prepareAttachments(files: readonly File[], upload?: (file: File) => Promise<string>): Promise<ComposerAttachment[]> {
  const added: ComposerAttachment[] = [];
  for (const file of files) {
    if (isImage(file)) {
      const data = await readBase64(file);
      const mimeType = imageMime(data);
      if (!mimeType || file.type !== mimeType) throw new Error(invalidImage);
      added.push({ kind: 'image', name: file.name || '粘贴的图片', size: file.size, image: { type: 'image', mimeType, data } });
    } else {
      if (!upload) throw new Error(filesUnavailable);
      added.push({ kind: 'file', name: file.name, size: file.size, path: await upload(file) });
    }
  }
  return added;
}

/** A document outline; SessionIcon has no file glyph. */
export function FileGlyph() {
  return <svg className="session-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3h8l4 4v14H6zM14 3v4h4" /></svg>;
}

function AttachmentList({ value, label, onRemove, disabled }: {
  value: readonly ComposerAttachment[]; label: string; onRemove?: (index: number) => void; disabled?: boolean;
}) {
  if (!value.length) return null;
  return <ul className="session-attachments-list" aria-label={label}>
    {value.map((item, index) => <li key={index}>
      {item.kind === 'image' ? <img src={`data:${item.image.mimeType};base64,${item.image.data}`} alt="" /> : <FileGlyph />}
      <span className="session-attachment-info">
        <span className="session-attachment-name" title={item.name}>{item.name}</span>
        <small>{describeSize(item.size)}</small>
      </span>
      {onRemove && <button type="button" disabled={disabled} aria-label={`移除附件 ${item.name}`} title="移除附件"
        onClick={() => onRemove(index)}><SessionIcon name="close" /></button>}
    </li>)}
  </ul>;
}

type Props = {
  value: readonly ComposerAttachment[];
  /** Validate, read and append the chosen files. */
  onAdd(files: File[]): void;
  onRemove(index: number): void;
  /** False when non-image files cannot be uploaded from this connection. */
  uploads: boolean;
  disabled?: boolean;
  busy?: boolean;
  /** Rendered between the pending list and the toolbar, such as memory references. */
  children?: ReactNode;
  settings: ReactNode;
  actions: ReactNode;
};

export function SessionAttachments({ value, onAdd, onRemove, uploads, disabled = false, busy = false, children, settings, actions }: Props) {
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const full = value.length >= maxAttachments;
  const unavailable = busy || full;
  const pickerTitle = uploads ? '添加本地文件' : '添加图片';
  return <div className="session-attachments">
    <input ref={input} type="file" accept={uploads ? undefined : [...imageTypes].join(',')} multiple hidden disabled={disabled}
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
    <div className="session-toolbar">
      <div className="session-composer-tools">
        <button ref={picker} className="session-chip session-paperclip" type="button" aria-label="添加附件"
          title={`${pickerTitle} · ${attachmentLimitText}`} disabled={disabled} aria-disabled={unavailable || undefined}
          aria-describedby={hintId} onClick={() => { if (!unavailable) input.current?.click(); }}><SessionIcon name="paperclip" /></button>
        {settings}
      </div>
      {actions}
    </div>
  </div>;
}
