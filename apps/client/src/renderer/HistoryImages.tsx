// The history's pictures (owner 2026-12-04): a sent message's or a tool result's images as thumbnails that zoom on a
// click (ImageZoom.tsx); an image the host left out over a limit names why, one that no longer loads is 「[图片]」.
import { createContext, useContext, useState } from 'react';
import type { HistoryImage } from '../../../../packages/contract/src/index.ts';
import { ImageZoom } from './ImageZoom.tsx';
import { historyImageLabel, historyImageName, historyImageUrl } from './history-images.ts';
import type { KeptImage } from './history-images.ts';
import './history-images.css';

/** The session whose image route a tool card's pictures come from (SessionView provides it around the thread). */
export const HistoryImageSession = createContext<string | undefined>(undefined);

function Picture({ image, sessionId, label }: { image: KeptImage; sessionId: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="history-image-note">[图片]</span>;
  const url = historyImageUrl(sessionId, image);
  return <ImageZoom src={url} alt={label} name={historyImageName(image)} mime={image.mimeType} className="history-image">
    <img src={url} alt={label} width={image.width} height={image.height} loading="lazy" decoding="async" onError={() => setFailed(true)} />
  </ImageZoom>;
}

/** `kind` names the list and each picture: 「消息图片 1」, 「工具结果图片 1」. `sessionId` falls back to HistoryImageSession. */
export function HistoryImages({ images, kind, sessionId }: { images: readonly HistoryImage[]; kind: '消息图片' | '工具结果图片'; sessionId?: string }) {
  const session = useContext(HistoryImageSession);
  const id = sessionId ?? session;
  if (!images.length || id === undefined) return null;
  let count = 0;
  return <ul className="history-images" aria-label={kind}>{images.map((image, index) => <li key={index}>
    {'omitted' in image ? <span className="history-image-note">{historyImageLabel(image.omitted)}</span>
      : <Picture image={image} sessionId={id} label={`${kind} ${++count}`} />}
  </li>)}</ul>;
}
