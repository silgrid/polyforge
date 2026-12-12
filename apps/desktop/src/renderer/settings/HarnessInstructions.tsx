import { useEffect, useState } from 'react';
import { errorText, harnessLabel } from '../../../../../packages/contract/src/index.ts';
import type { Harness } from '../../../../../packages/contract/src/index.ts';
import { object } from '../../../../../packages/contract/src/index.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import { usePhone } from '../mobile-shell.ts';
import { Button, Help, ReadState, Section } from './ui.tsx';
import './settings-harness-env.css';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › Harness › Pi / Claude Code › AGENTS.md: the Harness's global instructions file, from the host's
 * /api/settings/harness-instructions (packages/session/src/harness-instructions.ts; kept in step by
 * desktop/test/settings-harness-instructions.spec.ts and packages/session/test/harness-instructions.test.ts).
 *
 * GET → { claude: side, pi: side }, side { file, exists, content, version, error? }. POST { harness, content, version }
 * → the read after it; a file changed since the read is refused (409) and the draft stays, so nothing is overwritten
 * unseen. A phone only says to edit it on a computer and reads nothing.
 */

type Side = { file: string; exists: boolean; content: string; version: string; error?: string };
type Snapshot = Record<Harness, Side>;
/** An edit not saved yet, and the version of the file it started from (a save carries it). */
type Draft = { text: string; version: string };

const path = '/api/settings/harness-instructions';
const maxBytes = 256 * 1024;

function readSide(value: unknown): Side | undefined {
  const side = object(value);
  if (!side || typeof side.file !== 'string' || typeof side.exists !== 'boolean' || typeof side.content !== 'string' ||
      typeof side.version !== 'string' || (side.error !== undefined && typeof side.error !== 'string')) return;
  return { file: side.file, exists: side.exists, content: side.content, version: side.version,
    ...(typeof side.error === 'string' ? { error: side.error } : {}) };
}

function readSnapshot(value: unknown): Snapshot {
  const data = object(value);
  const claude = readSide(data?.claude);
  const pi = readSide(data?.pi);
  if (!claude || !pi) throw new Error('主机返回了无效的 AGENTS.md 设置。');
  return { claude, pi };
}

/** A Harness's AGENTS.md tab: one read each time it shows (a desktop's), then the file in a text area and 「保存」. */
export function HarnessInstructions({ harness, active, disabled }: { harness: Harness; active: boolean; disabled: boolean }) {
  const phone = usePhone();
  const [load, setLoad] = useState<{ snapshot?: Snapshot; error?: string; unsupported?: boolean }>();
  // Counts reads asked for (「重试」, 「重新读取」).
  const [revision, setRevision] = useState(0);
  const [drafts, setDrafts] = useState<Partial<Record<Harness, Draft>>>({});
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => setRevision(value => value + 1));
  useEffect(() => {
    if (!active || phone) return;
    const controller = new AbortController();
    hostJson(path, { signal: controller.signal }).then(data => setLoad({ snapshot: readSnapshot(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => error instanceof HostError && error.status === 404 ? { unsupported: true }
        : { snapshot: previous?.snapshot, error: errorText(error) });
    });
    return () => controller.abort();
  }, [active, phone, revision, lost]);
  useEffect(() => { setSaveError(''); setSaved(false); }, [harness, active]);
  const label = harnessLabel(harness);
  if (phone) return <Section id="instructions" title="AGENTS.md" scope="host"><Help>AGENTS.md 请在电脑上编辑。</Help></Section>;

  const side = load?.snapshot?.[harness];
  const draft = drafts[harness];
  const text = draft?.text ?? side?.content ?? '';
  const dirty = Boolean(side && draft && draft.text !== side.content);
  const tooLarge = new TextEncoder().encode(text).length > maxBytes;
  function reread() {
    setDrafts(({ [harness]: _, ...rest }) => rest);
    setSaveError('');
    setSaved(false);
    setRevision(value => value + 1);
  }
  async function save() {
    if (!side) return;
    setBusy(true);
    setSaveError('');
    setSaved(false);
    try {
      const data = await hostJson(path, { method: 'POST', body: { harness, content: text, version: draft?.version ?? side.version } });
      setLoad({ snapshot: readSnapshot(data) });
      setDrafts(({ [harness]: _, ...rest }) => rest);
      setSaved(true);
    } catch (error) {
      setSaveError(error instanceof HostError && error.status === 404 ? '此主机版本没有 AGENTS.md 设置，请先升级主机。' : errorText(error));
    } finally { setBusy(false); }
  }

  return <Section id="instructions" title="AGENTS.md" scope="host" className="pf-settings-harness-instructions">
    <Help>这台主机上 {label} 的所有会话都会读到（在终端里直接运行 {harness === 'claude' ? 'claude' : 'pi'} 也读）；工作项步骤不读。
      保存后对新开的会话生效，已在跑的会话不变。</Help>
    {!load ? <ReadState loading what="AGENTS.md" />
      : load.unsupported ? <Help>此主机版本没有 AGENTS.md 设置，请先升级主机。</Help> : <>
        <ReadState error={load.error && '无法读取 AGENTS.md。'} detail={load.error} onRetry={() => setRevision(value => value + 1)} />
        {side && <p className="pf-settings-muted">文件：<code>{side.file}</code>{!side.exists && !side.error && ' · 还没有这个文件，保存即创建。'}</p>}
        {side?.error && <div className="pf-settings-env-broken">
          <p className="pf-settings-error" role="alert">无法在这里编辑 {side.file}：{side.error}</p>
          <Button size="small" onClick={reread}>重新读取</Button>
        </div>}
        {side && !side.error && <>
          <textarea className="pf-inline-input pf-settings-instructions-text" aria-label={`${label} 的 AGENTS.md`} rows={16}
            spellCheck={false} value={text} disabled={disabled || busy}
            onChange={event => {
              const value = event.target.value;
              setSaved(false);
              setDrafts(previous => ({ ...previous, [harness]: { text: value, version: previous[harness]?.version ?? side.version } }));
            }} />
          {tooLarge && <p className="pf-settings-error" role="alert">内容最长 256 KiB。</p>}
          {saveError && <div className="pf-settings-env-broken">
            <p className="pf-settings-error" role="alert">{saveError} 这里的修改还在，可先复制保存再重新读取。</p>
            <Button size="small" onClick={reread}>重新读取</Button>
          </div>}
          <div className="pf-settings-env-actions">
            {saved && <span className="pf-settings-muted" role="status">已保存。</span>}
            <Button size="small" disabled={disabled || busy || !dirty || tooLarge} onClick={() => void save()}>保存</Button>
          </div>
        </>}
      </>}
  </Section>;
}
