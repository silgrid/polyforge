import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parsePipelineProgress, type LanePipeline, type PipelineProgressView } from '@polyforge/contract';

export const PIPELINE_PROGRESS_MAX_BYTES = 256 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveInside(dir: string, relPath: string): { ok: true; file: string } | { ok: false; missing?: true; error: string } {
  if (!relPath || relPath.includes('\0') || /^[a-zA-Z]:/.test(relPath) || isAbsolute(relPath)) {
    return { ok: false, error: '进度文件路径越界或无效' };
  }
  const parts = relPath.split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..')) {
    return { ok: false, error: '进度文件路径越界或无效' };
  }
  let realBase: string;
  try {
    realBase = realpathSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, missing: true, error: '' };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const candidate = resolve(realBase, relPath);
  if (!isWithin(realBase, candidate)) return { ok: false, error: '进度文件路径越界或无效' };
  let probe = candidate;
  while (probe !== realBase) {
    try {
      const realProbe = realpathSync(probe);
      if (realProbe !== realBase && !isWithin(realBase, realProbe)) {
        return { ok: false, error: '进度文件路径越界或无效' };
      }
      if (probe === candidate) return { ok: true, file: realProbe };
      return { ok: false, missing: true, error: '' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { ok: false, missing: true, error: '' };
}

function readBoundedFile(file: string): { ok: true; text: string } | { ok: false; missing?: true; error: string } {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(file, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, missing: true, error: '' };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { ok: false, error: '进度路径不是普通文件' };
    if (stats.size > PIPELINE_PROGRESS_MAX_BYTES) return { ok: false, error: '文件超过 256 KB 上限' };
    const limit = PIPELINE_PROGRESS_MAX_BYTES + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stats.size, 4096), limit));
    while (total < limit) {
      const got = readSync(fd, buf, 0, Math.min(buf.length, limit - total), null);
      if (got <= 0) break;
      total += got;
      if (total > PIPELINE_PROGRESS_MAX_BYTES) return { ok: false, error: '文件超过 256 KB 上限' };
      chunks.push(Buffer.from(buf.subarray(0, got)));
    }
    try {
      return { ok: true, text: utf8.decode(Buffer.concat(chunks, total)) };
    } catch {
      return { ok: false, error: '进度文件不是有效的 UTF-8 文本' };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    closeSync(fd);
  }
}

function readOnePipeline(dir: string, pipeline: LanePipeline): PipelineProgressView {
  const base = {
    progress: pipeline.progress,
    ...(pipeline.label ? { label: pipeline.label } : {}),
    steps: [...pipeline.steps],
  };
  const resolved = resolveInside(dir, pipeline.progress);
  if (!resolved.ok) {
    if (resolved.missing) return { ...base, status: 'missing' };
    return { ...base, status: 'invalid', error: resolved.error };
  }
  const content = readBoundedFile(resolved.file);
  if (!content.ok) {
    if (content.missing) return { ...base, status: 'missing' };
    return { ...base, status: 'invalid', error: content.error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...base, status: 'invalid', error: `JSON 解析失败：${detail}` };
  }
  const result = parsePipelineProgress(parsed, pipeline.steps);
  if (!result.ok) return { ...base, status: 'invalid', error: result.error };
  return { ...base, status: 'ok', units: result.units };
}

export function readPipelineProgress(
  dir: string,
  pipelines: readonly LanePipeline[] | undefined,
): PipelineProgressView[] | undefined {
  if (!pipelines?.length) return undefined;
  return pipelines.map(pipeline => readOnePipeline(dir, pipeline));
}
