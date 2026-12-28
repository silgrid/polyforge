// An image the host left out over a limit names why; one that fails to load is 「[图片]」.
import { createContext, useContext, useState } from 'react';
import type { HistoryImage } from '@polyforge/contract';
import { ImageZoom } from '../kit/ImageZoom.tsx';
import { historyImageLabel, historyImageName, historyImageUrl } from './history-images.ts';
import type { KeptImage } from './history-images.ts';
import './history-images.css';

/** SessionView provides it around the thread, for a tool card's pictures. */
export const HistoryImageSession = createContext<string | undefined>(undefined);

function Picture({ image, sessionId, label }: { image: KeptImage; sessionId: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="history-image-note">[图片]</span>;
  const url = historyImageUrl(sessionId, image);
  return <ImageZoom src={url} alt={label} name={historyImageName(image)} mime={image.mimeType} className="history-image">
    <img src={url} alt={label} width={image.width} height={image.height} loading="lazy" decoding="async" onError={() => setFailed(true)} />
  </ImageZoom>;
}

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
