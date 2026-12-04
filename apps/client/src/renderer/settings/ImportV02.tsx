// The sidebar workspace menu's 「导入」 dialog and 「导出」 (workstation/service/import-v02-upload.ts;
// lanes/D26-dist/MIG-UP/interface.md 增量 2). 「导入」: pick a v0.2 export package; it goes up in chunks (resumable:
// an unfinished upload of the same file continues), the host checks its sha256, writes import.json and the token and
// opens the import conversation in the ordinary session list, which the page then switches to. The dialog also hands out
// the export tool for the v0.2 workstation. 「导出」: the host opens the export conversation, which the page switches to.
import { useEffect, useRef, useState } from 'react';
import { fetchWithLogin } from '../host-login.ts';
import { Button, Dialog } from '../ui/index.ts';
import { dropUpload, kitPath, readUploads, startExport, uploadPackage } from './import-v02-client.ts';
import type { Imported, Kit, Upload, UploadProgress } from './import-v02-client.ts';
import './import-v02.css';

/** A session the host started: the page lists and opens it before the next list read. */
export type StartedSession = { id: string; title: string; harness: 'pi' | 'claude'; cwd: string };

const send = (path: string, init?: RequestInit) => fetchWithLogin(path, init);
const failureText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 「导出」: the export conversation in `path`. */
export async function exportWorkspace(path: string): Promise<StartedSession> {
  return { ...await startExport(send, path), cwd: path };
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

const percent = (done: number, total: number) => total ? Math.floor(done / total * 100) : 0;

function progressText(progress: UploadProgress, rate?: number): string {
  const { done, total } = progress;
  if (progress.phase === 'hashing') return `正在核对已上传的部分 · ${bytes(done)} / ${bytes(total)}`;
  if (progress.phase === 'verifying') return '已传完，正在校验 sha256…';
  if (progress.phase === 'retrying') {
    return `连接中断（${progress.reason}），${Math.round(progress.waitMs / 1000)} 秒后从 ${bytes(done)} 处接着传（第 ${progress.attempt} 次重试）…`;
  }
  return `正在上传 · ${bytes(done)} / ${bytes(total)}（${percent(done, total)}%）${rate ? ` · ${bytes(Math.round(rate))}/s` : ''}`;
}

export function ImportV02Dialog({ workspace, onClose, onOpened }: {
  workspace: { path: string; name: string }; onClose: () => void; onOpened: (session: StartedSession) => void;
}) {
  const [info, setInfo] = useState<{ uploads: Upload[]; kit: Kit | null }>();
  const [readError, setReadError] = useState('');
  const [file, setFile] = useState<File>();
  const [progress, setProgress] = useState<UploadProgress>();
  const [rate, setRate] = useState<number>();
  const [error, setError] = useState('');
  const [landed, setLanded] = useState<Imported>();
  const controller = useRef<AbortController>(undefined);
  const picker = useRef<HTMLInputElement>(null);
  const expected = useRef<Upload>(undefined);
  const sample = useRef<{ at: number; done: number }>(undefined);
  const running = Boolean(file);

  function load() {
    readUploads(send, workspace.path).then(value => { setInfo(value); setReadError(''); }, failure => setReadError(failureText(failure)));
  }
  useEffect(load, [workspace.path]); // eslint-disable-line react-hooks/exhaustive-deps -- once per opened dialog

  function choose(upload?: Upload) {
    expected.current = upload;
    setError('');
    picker.current?.click();
  }

  function track(next: UploadProgress) {
    setProgress(next);
    if (next.phase !== 'uploading') return;
    const now = performance.now();
    const last = sample.current;
    if (last && next.done > last.done && now > last.at) setRate((next.done - last.done) / ((now - last.at) / 1000));
    sample.current = { at: now, done: next.done };
  }

  async function start(chosen: File) {
    const want = expected.current;
    expected.current = undefined;
    if (want && (chosen.name !== want.name || chosen.size !== want.size || Math.floor(chosen.lastModified) !== want.lastModified)) {
      setError(`所选文件与未完成的上传「${want.name}」不一致（名称、大小或修改时间不同）。请选同一个文件，或放弃它后重新上传。`);
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    sample.current = undefined;
    setRate(undefined);
    setLanded(undefined);
    setError('');
    setFile(chosen);
    try {
      const done = await uploadPackage({ file: chosen, workspace: workspace.path, send, signal: abort.signal, onProgress: track });
      if ('id' in done.session) {
        onOpened({ ...done.session, cwd: workspace.path });
        onClose();
        return;
      }
      setLanded(done);
    } catch (failure) {
      if ((failure as Error)?.name !== 'AbortError') setError(failureText(failure));
    } finally {
      if (controller.current === abort) controller.current = undefined;
      setFile(undefined);
      setProgress(undefined);
      load();
    }
  }

  async function giveUp(upload: Upload) {
    try { await dropUpload(send, upload.id); }
    catch (failure) { setError(failureText(failure)); }
    load();
  }

  const kit = info?.kit;
  return <Dialog title={`导入 v0.2 数据 · ${workspace.name}`} size="medium" className="pf-import-v02-dialog"
    // An upload in progress is cancelled with its own button, never by a stray Escape.
    onClose={() => { if (!running) onClose(); }}
    footer={running ? <Button onClick={() => controller.current?.abort()}>取消上传</Button> : <Button onClick={onClose}>关闭</Button>}>
    <p>选择 v0.2 导出的数据包（<code>pf-v02-export-….tar.gz</code>）。上传完成、核对 sha256 后，主机会在会话列表新建导入对话并切换过去：{''
      }AI 会先讲清要导入什么、逐项问你冲突，再执行。</p>
    <input ref={picker} type="file" hidden accept=".gz,.tgz,application/gzip" aria-label="选择数据包"
      onChange={event => { const chosen = event.target.files?.[0]; event.target.value = ''; if (chosen) void start(chosen); }} />
    {!running && <Button kind="primary" onClick={() => choose()}>选择数据包…</Button>}
    {running && <div className="pf-import-v02-progress" role="group" aria-label="上传进度">
      <p className="pf-import-v02-file">{file!.name}<small>{bytes(file!.size)}</small></p>
      <progress max={file!.size} value={progress?.done ?? 0} aria-label="上传进度" />
      <p className="pf-import-v02-muted" role="status">{progress ? progressText(progress, rate) : '正在开始上传…'}</p>
    </div>}
    {error && <p className="pf-import-v02-error" role="alert">{error}</p>}
    {landed && 'error' in landed.session && <p className="pf-import-v02-error" role="alert">
      数据包已就绪（<code>{landed.import.dir}/</code>），但{landed.session.error}可以在这个工作空间新建会话，发送：{''
      }<code>用 import-v02 skill 导入 {landed.import.importJson}</code></p>}
    {!running && Boolean(info?.uploads.length) && <section className="pf-import-v02-pending" aria-label="未完成的上传">
      <h3>未完成的上传</h3>
      <ul>{info!.uploads.map(upload => <li key={upload.id}>
        <span>{upload.name}<small>已传 {bytes(upload.received)} / {bytes(upload.size)}（{percent(upload.received, upload.size)}%）</small></span>
        <Button size="small" onClick={() => choose(upload)}>选同一文件继续…</Button>
        <Button size="small" kind="plain" onClick={() => void giveUp(upload)}>放弃</Button>
      </li>)}</ul>
    </section>}
    {readError && <p className="pf-import-v02-error" role="alert">{readError}</p>}
    <section className="pf-import-v02-kit" aria-label="导出工具">
      <h3>导出工具（在 v0.2 用）</h3>
      {kit ? <>
        <div className="pf-import-v02-download">
          <a className="pf-import-v02-link" href={kitPath} download={kit.file}>下载导出工具</a>
          <small>{kit.file} · {bytes(kit.size)} · sha256 <code>{kit.sha256}</code></small>
        </div>
        <p className="pf-import-v02-muted">在 v0.2 Pi Web 的文件浏览器里上传它，让 AI 核对 sha256 并解压到 <code>{kit.dirs[0]}/</code>（Claude 为 <code>{kit.dirs[1]}/</code>），{''
          }再让 AI 执行导出 skill；导出后在 Pi Web 文件浏览器下载数据包，回到这里上传。</p>
      </> : info && <p className="pf-import-v02-muted">这台主机没有导出工具（从源码运行的主机不带）。</p>}
    </section>
  </Dialog>;
}
