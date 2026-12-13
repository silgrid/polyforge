import { op } from '../op.ts';

const login = ['user', 'device'] as const;

export const previewOps = [
  op('preview', 'GET /frame/', login),
  op('preview', 'HEAD /frame/', login),
  op('preview', 'GET /frame/frame.js', login),
  op('preview', 'HEAD /frame/frame.js', login),
  op('preview', 'GET /files', login),
  op('preview', 'HEAD /files', login),
  op('preview', 'GET /files/{path...}', login),
  op('preview', 'HEAD /files/{path...}', login),
  op('preview', '* /preview/{path...}', login),
  op('preview', 'UPGRADE /preview/{path...}', login),
] as const;
