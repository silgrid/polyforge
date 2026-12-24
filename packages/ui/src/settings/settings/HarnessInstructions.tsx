import { useEffect, useState } from 'react';
import { errorText, harnessLabel } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { object } from '@polyforge/contract';
import { HostError, hostJson } from '../../kit/host-login.ts';
import { usePhone } from '../../kit/mobile-shell.ts';
import { Button, Empty, ReadState } from '../../kit/settings/ui.tsx';
import { HelpTip, SettingBlock, SettingsSection } from '@polyforge/ui/kit/components';
import './settings-harness-env.css';
import { useHarnessRead } from '../harness-read.ts';

/*
 * 设置 › Harness › Pi / Claude Code › AGENTS.md: the Harness's global instructions file, from the host's
 * /api/settings/harness-instructions (packages/session/src/harness-instructions.ts; kept in step by
 * desktop/test/settings-harness-instructions.spec.ts and packages/session/test/harness-instructions.test.ts).
 *
 * GET → { claude: side, pi: side }, side { file, exists, content, version, error?, claudeMdRules? }. POST { harness, content, version }
 * → the read after it; a file changed since the read is refused (409) and the draft stays, so nothing is overwritten
 * unseen. A phone only says to edit it on a computer and reads nothing.
 */

type Side = { file: string; exists: boolean; content: string; version: string; error?: string; claudeMdRules?: boolean };
type Snapshot = Record<Harness, Side>;
/** An edit not saved yet, and the version of the file it started from (a save carries it). */
type Draft = { text: string; version: string };

const path = '/api/settings/harness-instructions';
const maxBytes = 256 * 1024;

function readSnapshot(value: unknown): Snapshot {
  return object(value) as Snapshot;
}

/** A Harness's AGENTS.md tab: one read each time it shows (a desktop's), then the file in a text area and 「保存」. */
export function HarnessInstructions({ harness, active, disabled }: { harness: Harness; active: boolean; disabled: boolean }) {
  const phone = usePhone();
  const { load, setLoad, retry } = useHarnessRead(path, readSnapshot, active);
  const [drafts, setDrafts] = useState<Partial<Record<Harness, Draft>>>({});
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setSaveError(''); setSaved(false); }, [harness, active]);
  const label = harnessLabel(harness);
  if (phone) return <SettingsSection id="instructions" title="AGENTS.md">
    <SettingBlock><p className="pf-settings-muted" role="note">AGENTS.md 请在电脑上编辑。</p></SettingBlock>
  </SettingsSection>;

  const side = load?.snapshot?.[harness];
  const draft = drafts[harness];
  const text = draft?.text ?? side?.content ?? '';
  const dirty = Boolean(side && draft && draft.text !== side.content);
  const tooLarge = new TextEncoder().encode(text).length > maxBytes;
  function reread() {
    setDrafts(({ [harness]: _, ...rest }) => rest);
    setSaveError('');
    setSaved(false);
    retry();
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

  return <SettingsSection id="instructions" title="AGENTS.md" className="pf-settings-harness-instructions pf-set-untitled">
    {!load ? <SettingBlock><ReadState loading what="AGENTS.md" /></SettingBlock>
      : load.unsupported ? <SettingBlock><Empty>此主机版本没有 AGENTS.md 设置，请先升级主机。</Empty></SettingBlock> : <>
        {load.error && <SettingBlock><ReadState error="无法读取 AGENTS.md。" detail={load.error} onRetry={retry} /></SettingBlock>}
        {side?.error && <SettingBlock><div className="pf-settings-env-broken">
          <p className="pf-settings-error" role="alert">无法在这里编辑 {side.file}：{side.error}</p>
          <Button size="small" onClick={reread}>重新读取</Button>
        </div></SettingBlock>}
        {side && !side.error && <>
          {side.claudeMdRules && <SettingBlock><p className="pf-settings-muted" role="note"><code>CLAUDE.md</code> 里原有的规则仍然生效。</p></SettingBlock>}
          <SettingBlock><textarea className="pf-inline-input pf-settings-instructions-text" aria-label={`${label} 的 AGENTS.md`} rows={16}
            placeholder={side.exists ? undefined : '还没有这个文件，保存即创建。'} spellCheck={false} value={text} disabled={disabled || busy}
            onChange={event => {
              const value = event.target.value;
              setSaved(false);
              setDrafts(previous => ({ ...previous, [harness]: { text: value, version: previous[harness]?.version ?? side.version } }));
            }} /></SettingBlock>
          {tooLarge && <SettingBlock><p className="pf-settings-error" role="alert">内容最长 256 KiB。</p></SettingBlock>}
          {saveError && <SettingBlock><div className="pf-settings-env-broken">
            <p className="pf-settings-error" role="alert">{saveError} 这里的修改还在，可先复制保存再重新读取。</p>
            <Button size="small" onClick={reread}>重新读取</Button>
          </div></SettingBlock>}
          <SettingBlock><div className="pf-settings-env-actions">
            <code className="pf-set-mono pf-settings-grow">{side.file}{harness !== 'antigravity' && <> <HelpTip>工单步骤不读这个文件。</HelpTip></>}</code>
            {saved && <span className="pf-settings-muted" role="status">已保存。</span>}
            <Button size="small" disabled={disabled || busy || !dirty || tooLarge} onClick={() => void save()}>保存</Button>
          </div></SettingBlock>
        </>}
      </>}
  </SettingsSection>;
}
