import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { parsePipelineProgress, type LanePipeline, type PipelineProgressView } from '@polyforge/contract';

export const PIPELINE_PROGRESS_MAX_BYTES = 256 * 1024;

function resolveInside(dir: string, relPath: string): string | undefined {
  if (!relPath || relPath.includes('\0') || /^[a-zA-Z]:/.test(relPath) || isAbsolute(relPath)) return undefined;
  const base = resolve(dir);
  const target = resolve(base, relPath);
  const rel = relative(base, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return target;
}

function readBoundedFile(file: string): { ok: true; text: string } | { ok: false; missing?: true; error: string } {
  let fd: number;
  try {
    fd = openSync(file, 'r');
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
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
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
  const file = resolveInside(dir, pipeline.progress);
  if (!file) return { ...base, status: 'invalid', error: '进度文件路径越界或无效' };
  const content = readBoundedFile(file);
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
