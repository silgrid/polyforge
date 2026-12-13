import { socketOps } from './socket.ts';
import { httpOps } from './http.ts';
import { previewOps } from './preview.ts';

export const OPS = [...socketOps, ...httpOps, ...previewOps] as const;

export function socketOperation(method: string, path: string) {
  const row = socketOps.find(op => op.method === (method || '*') && op.path === path);
  if (!row) throw new Error(`undeclared station operation: ${method} ${path}`);
  return row;
}

export { socket } from './socket.ts';
