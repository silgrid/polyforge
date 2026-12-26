// The images of the team chat: the ones that wait in each chat's message box with the button that picks them, and the ones
// a message shows.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { errorText, type ImageAttachment } from '@polyforge/contract';
import { checkImageLimits, shrinkImage, type PreparedImage } from '../kit/image-attachments.ts';
import { ImageZoom } from '../kit/ImageZoom.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { Button, ConfirmDialog, ErrorDetail, toast, useClosed } from '../kit/ui/index.ts';
import { at, request, type Message, type MessageImage, type Params } from './team-request.ts';

const none: readonly PreparedImage[] = [];

/** The images each chat's box holds until they are sent; a reload forgets them. `unavailable`: why the AIHub takes none. */
export function useChatImages(unavailable: string | undefined) {
  const [pending, setPending] = useState<ReadonlyMap<string, readonly PreparedImage[]>>(() => new Map());
  // What is read of a file later joins what the box holds by then.
  const latest = useRef(pending);
  const [reading, setReading] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string | undefined>>(() => new Map());
  useEffect(() => setErrors(new Map()), [unavailable]);
  const of = (key: string | undefined) => key === undefined ? none : pending.get(key) ?? none;
  const fail = (key: string, error?: string) => setErrors(current => new Map(current).set(key, error));
  const count = (key: string, by: number) => setReading(current => new Map(current).set(key, (current.get(key) ?? 0) + by));
  function change(key: string, to: (held: readonly PreparedImage[]) => readonly PreparedImage[]) {
    latest.current = new Map(latest.current).set(key, to(latest.current.get(key) ?? none));
    setPending(latest.current);
    fail(key);
  }
  return {
    pending, of,
    reading: (key: string | undefined) => key !== undefined && (reading.get(key) ?? 0) > 0,
    error: (key: string) => errors.get(key),
    async add(key: string, files: File[]) {
      if (unavailable) return fail(key, unavailable);
      count(key, 1);
      try {
        // Too many are refused before any is read.
        checkImageLimits(latest.current.get(key) ?? none, files.map(() => ({ size: 0 })));
        const added: PreparedImage[] = [];
        for (const file of files) added.push(await shrinkImage(file));
        checkImageLimits(latest.current.get(key) ?? none, added);
        change(key, held => [...held, ...added]);
      } catch (error) {
        fail(key, errorText(error));
      } finally {
        count(key, -1);
      }
    },
    drop: (key: string, gone: readonly PreparedImage[]) => change(key, held => held.filter(image => !gone.includes(image))),
  };
}

/** The button that picks images, and beside it why none can be, what is being done or what went wrong. */
export function ImagePicker({ button, unavailable, reading, error, onPick }: {
  button: RefObject<HTMLButtonElement | null>; unavailable?: string; reading: boolean; error?: string; onPick: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const text = reading ? '正在处理图片…' : error ?? unavailable;
  return <>
    <input ref={input} type="file" accept="image/*" multiple hidden onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = '';
      if (files.length) onPick(files);
    }} />
    <button ref={button} type="button" className="shell-button shell-icon-button team-messages-picker" aria-label="添加图片"
      title={unavailable ?? '添加图片，也可以直接粘贴'} disabled={unavailable !== undefined} onClick={() => input.current?.click()}><SessionIcon name="image" /></button>
    {text && <p className="team-messages-picker-note" role={!reading && error ? 'alert' : 'status'}>{text}</p>}
  </>;
}

const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

function Picture({ src, image, label }: { src: string; image: MessageImage; label: string }) {
  const [failed, setFailed] = useState(false);
  // Each read of the chat names its images anew: one that failed is tried again, out of sight until it is there.
  useEffect(() => {
    if (!failed) return;
    const again = new Image();
    again.onload = () => setFailed(false);
    again.src = src;
  }, [image]); // eslint-disable-line react-hooks/exhaustive-deps
  if (failed) return <span className="team-messages-image-note">图片打不开</span>;
  return <ImageZoom src={src} alt={label} name={`图片.${extensions[image.mime]}`} mime={image.mime as ImageAttachment['mimeType']}>
    <img src={src} alt={label} loading="lazy" decoding="async" onError={() => setFailed(true)} />
  </ImageZoom>;
}

/** A message's images, each in a frame of one height whether it is there yet or not. `onDeleted`: the owner's own, to be deleted. */
export function MessageImages({ message, params, onDeleted }: { message: Message; params: Params; onDeleted?: (image: string) => void }) {
  const [removal, setRemoval] = useState<{ id: string; busy?: true; error?: string }>();
  // Whether the confirmation is still on screen: closing it never waits for the delete.
  const shown = useRef(removal);
  shown.current = removal;
  const closed = useClosed();
  const root = useRef<HTMLDivElement>(null);
  /** The place of an image that goes with the focus in it. */
  const leaving = useRef<number>(undefined);
  useLayoutEffect(() => {
    const place = leaving.current === undefined ? undefined : root.current?.children[leaving.current];
    leaving.current = undefined;
    const buttons = place?.closest('li')?.querySelectorAll('button') ?? [];
    [...buttons].find(button => place!.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)?.focus({ preventScroll: true });
  }, [message]);
  const { images = [] } = message;
  const address = (id: string) => at(`/api/team-message-images/${encodeURIComponent(message.id)}/${encodeURIComponent(id)}`, params);

  async function remove(id: string) {
    setRemoval({ id, busy: true });
    const inSight = () => !closed.current && shown.current?.id === id;
    try {
      await request(address(id), new AbortController().signal, { method: 'DELETE' });
      const place = images.findIndex(image => image.id === id);
      if (inSight() || root.current?.children[place]?.contains(document.activeElement)) leaving.current = place;
      if (inSight()) setRemoval(undefined);
      else toast('已删除图片。');
      onDeleted?.(id);
    } catch (error) {
      if (inSight()) setRemoval({ id, error: errorText(error) });
      else toast(`删除图片出错：${errorText(error)}`, { tone: 'error' });
    }
  }

  return <div ref={root} className="team-messages-images" role="group" aria-label="图片" data-single={images.length === 1 || undefined}>
    {images.map((image, index) => image.deleted ? <p key={image.id} className="team-messages-image-note">图片已删除</p>
      : <div key={image.id} className="team-messages-image">
        <Picture src={address(image.id)} image={image} label={`图片 ${index + 1}`} />
        {onDeleted && <Button size="small" aria-label={`删除图片 ${index + 1}`} onClick={() => setRemoval({ id: image.id })}>删除</Button>}
      </div>)}
    {removal && <ConfirmDialog title="删除这张图片？" danger busy={removal.busy} message={<>
      <p>图片会从 AIHub 上删掉，不能找回；消息里的文字留着。</p>
      {removal.error && <ErrorDetail className="desktop-form-error team-messages-removal-error">{removal.error}</ErrorDetail>}
    </>} confirmLabel={removal.busy ? '正在删除…' : removal.error ? '重试删除' : '删除图片'}
      onConfirm={() => void remove(removal.id)} onCancel={() => setRemoval(undefined)} />}
  </div>;
}
