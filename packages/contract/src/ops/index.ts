import { socketOps } from './socket.ts';
import { httpOps } from './http.ts';
import { previewOps } from './preview.ts';

export const OPS = [...socketOps, ...httpOps, ...previewOps] as const;
