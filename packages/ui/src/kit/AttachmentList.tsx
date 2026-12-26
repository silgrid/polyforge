import { formatBytes } from './format.ts';
import type { AttachedImage } from './image-attachments.ts';
import { ImageZoom } from './ImageZoom.tsx';
import { SessionIcon } from './SessionIcon.tsx';
import './attachment-list.css';

type PendingAttachment = { name: string; size: number; image?: AttachedImage };

/** The attachments that wait to be sent: an image's zoomable thumbnail or a file's icon, the name, the size and 移除. */
export function AttachmentList({ value, label, onRemove, disabled }: {
  value: readonly PendingAttachment[]; label: string; onRemove?: (index: number) => void; disabled?: boolean;
}) {
  if (!value.length) return null;
  return <ul className="attachment-list" aria-label={label}>
    {value.map((item, index) => <li key={index}>
      {item.image ? <ImageZoom src={`data:${item.image.mimeType};base64,${item.image.data}`} name={item.name}>
        <img src={`data:${item.image.mimeType};base64,${item.image.data}`} alt="" /></ImageZoom> : <SessionIcon name="file" />}
      <span className="attachment-list-info">
        <span className="attachment-list-name" title={item.name}>{item.name}</span>
        <small>{formatBytes(item.size)}</small>
      </span>
      {onRemove && <button type="button" disabled={disabled} aria-label={`移除附件 ${item.name}`} title="移除附件"
        onClick={() => onRemove(index)}><SessionIcon name="close" /></button>}
    </li>)}
  </ul>;
}
