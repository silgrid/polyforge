import type { ChildProcess } from 'node:child_process';
import { signalGroup } from '@polyforge/kernel';
import { projectImageBlocks } from '../history-images.ts';
import type { HistoryImage, RawImage } from '../history-images.ts';
import { noteStepProcesses } from '../runtime/proc/procinfo_darwin.ts';

export const PERMISSION_TIMEOUT_MS = 30 * 60_000;
export const ALLOW_SESSION_LABEL = '本会话都允许';
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

export type ImageSaver = (image: RawImage) => HistoryImage;

export function bindImageSaver(saveImage: ImageSaver | undefined): ImageSaver | undefined {
  return saveImage ? image => saveImage(image) : undefined;
}

export interface ProcessStopper {
  stop(): void;
  disarm(): void;
}

export interface ProcessStopperOptions {
  child: ChildProcess;
  dispatchEnv?: Readonly<Record<string, string>>;
  closeInput(): void;
  graceMs: number;
  killAfterMs?: number;
  grouped?: boolean;
  unref?: boolean;
  open?: () => boolean;
  onGrace?: () => void;
}

export function createProcessStopper(opts: ProcessStopperOptions): ProcessStopper {
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const open = opts.open ?? (() => true);
  const send = (signal: NodeJS.Signals): void => {
    if (opts.grouped) signalGroup(opts.child, signal, open());
    else if (open()) opts.child.kill(signal);
  };
  const arm = (run: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(run, ms);
    if (opts.unref) timer.unref();
    return timer;
  };
  return {
    stop(): void {
      noteStepProcesses(opts.dispatchEnv, opts.child.pid);
      opts.closeInput();
      stopTimer = arm(() => {
        if (opts.onGrace) {
          opts.onGrace();
        } else if (opts.killAfterMs !== undefined) {
          send('SIGTERM');
          killTimer = arm(() => send('SIGKILL'), opts.killAfterMs);
        } else {
          send('SIGKILL');
        }
      }, opts.graceMs);
    },
    disarm(): void {
      clearTimeout(stopTimer);
      clearTimeout(killTimer);
      stopTimer = undefined;
      killTimer = undefined;
    },
  };
}

export function userEchoMessage(text: string, images: readonly RawImage[], save?: ImageSaver): Record<string, unknown> {
  const blocks: Record<string, unknown>[] = [];
  if (text) blocks.push({ type: 'text', text });
  for (const image of images) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  const { content } = projectImageBlocks(blocks, save, true);
  return { role: 'user', content, timestamp: Date.now() };
}
