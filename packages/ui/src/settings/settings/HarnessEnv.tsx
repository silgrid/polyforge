import { useEffect, useState } from 'react';
import { secretLikeName } from '@polyforge/contract';
import { errorText, harnessLabel } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { object } from '@polyforge/contract';
import { HostError, hostJson } from '../../kit/host-login.ts';
import { usePhone } from '../../kit/mobile-shell.ts';
import { ConfirmDialog } from '../../kit/ui/index.ts';
import { GroupField, GroupSecret, InlineAdd, InlineField, InlineSecret, useInlineGroup } from '../../kit/settings/inline.tsx';
import { Button, Empty, ReadState, StatusBadge } from '../../kit/settings/ui.tsx';
import { HelpTip, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import './settings-harness-env.css';
import { useHarnessRead } from '../harness-read.ts';

/*
 * 设置 › Harness › Pi / Claude Code › 环境变量: the variables every process of that harness the host starts
 * carries, for the whole host, from the host's /api/settings/harness-env (station/src/harness-env.ts; the shapes
 * are its answers as the page reads them, kept in step by desktop/test/settings-harness-env.spec.ts and the service's
 * harness-env.test.ts).
 *
 * GET → { claude: side, pi: side }, side { version, rows: [{ name, managed?, value? }], error? } — a plain variable's value
 * comes with it. POST one entry: { action: 'set' | 'delete', harness, name, value?, version } → the read after it;
 * { action: 'reveal', harness, name } → { value }. A plain value shows and is edited in plain text; a row without one (its
 * name looks like a secret, secretLikeName) shows masked, 「显示」 reads it once, and leaving the tab masks it again; the
 * add form's value field follows the typed name by the same rule. A row the gateway (授权状态) owns, or a Claude sign-in the owner wrote by hand (授权状态 leaves that file to the
 * owner), has no button; a name polyforge sets that a hand edit put there may only be deleted. A phone only says where
 * to edit them.
 */

type Managed = 'gateway' | 'signin' | 'reserved';
type EnvRow = { name: string; managed?: Managed; value?: string };
type EnvSide = { version: string; rows: EnvRow[]; error?: string };
export type HarnessEnvSnapshot = Partial<Record<Harness, EnvSide>>;

const path = '/api/settings/harness-env';
const maxEntries = 64;
const maxValueBytes = 8 * 1024;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
class NotSupported extends Error {}

function readSide(value: unknown): EnvSide {
  const side = object(value) ?? {};
  return { version: side.version as string, rows: (side.rows as EnvRow[]).map(row => {
    const entry = object(row) ?? {};
    return { name: entry.name as string, ...(entry.managed ? { managed: entry.managed as Managed } : {}),
      ...(entry.value ? { value: entry.value as string } : {}) };
  }), ...(side.error ? { error: side.error as string } : {}) };
}

export function readHarnessEnv(value: unknown): HarnessEnvSnapshot {
  return { claude: readSide(object(value)?.claude), pi: readSide(object(value)?.pi) };
}

const nameProblem = (value: string) => !value.trim() ? '请输入变量名。'
  : namePattern.test(value.trim()) ? undefined : '变量名只能包含字母、数字和下划线，不能以数字开头。';
const valueProblem = (value: string) => value.includes('\0') || new TextEncoder().encode(value).length > maxValueBytes
  ? '变量值不能包含空字符，最长 8 KiB。' : undefined;

/** The add form's value field: plain text, masked once the typed name looks like a secret. */
function NewValue() {
  const { draft } = useInlineGroup<{ name: string; value: string }>();
  return secretLikeName(draft.name.trim())
    ? <GroupSecret name="value" configured={false} label="值" layout="stack" trim={false} validate={valueProblem} placeholder="值" />
    : <GroupField name="value" label="值" layout="stack" mono trim={false} validate={valueProblem} placeholder="值" />;
}

const managedLabel: Record<Managed, string> = { gateway: '由「授权状态」的网关管理',
  signin: '认证变量，在「授权状态」管理', reserved: 'polyforge 自用，不能修改' };

/**
 * A Harness's 环境变量 tab: one read each time it shows (a desktop's; a phone reads nothing), then the list with its
 * values masked, each editable in place, revealed once on 「显示」 and deleted after a confirmation, and 「添加变量」.
 * A write that is refused reads the list again, so the next one carries the file's current version.
 */
export function HarnessEnv({ harness, active, disabled }: { harness: Harness; active: boolean; disabled: boolean }) {
  const phone = usePhone();
  const { load, setLoad, retry } = useHarnessRead(path, readHarnessEnv, active, { skip: harness === 'antigravity', basis: harness });
  const [shown, setShown] = useState<Record<string, string>>({});
  const [revealError, setRevealError] = useState('');
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  // Another Harness's list shows, or the tab is left: what was revealed hides again and leaves the page.
  useEffect(() => { setShown({}); setRevealError(''); }, [harness, active]);
  const label = harnessLabel(harness);
  const help = harness === 'claude'
    ? '对新会话和新步骤生效；运行中的会话要重开。 Claude Code 的变量写在 ~/.claude/settings.json 的 env 里。名字含 TOKEN、KEY、SECRET、PASSWORD、PASSWD、CREDENTIAL 或 AUTH 的当作密钥，值默认遮住，点「显示」才读出。PATH、HOME、PF_* 等由 polyforge 设置，不能在这里改。'
    : '在终端里直接运行 pi 不带这些变量；对新会话和新步骤生效，运行中的会话要重开。 Claude Code 的变量写在 ~/.claude/settings.json 的 env 里。名字含 TOKEN、KEY、SECRET、PASSWORD、PASSWD、CREDENTIAL 或 AUTH 的当作密钥，值默认遮住，点「显示」才读出。PATH、HOME、PF_* 等由 polyforge 设置，不能在这里改。';
  if (harness === 'antigravity') return <SettingsSection id="env" title="环境变量">
    <SettingBlock><p className="pf-settings-muted" role="note">Antigravity 暂不支持在主机环境变量中配置。</p></SettingBlock>
  </SettingsSection>;
  if (phone) return <SettingsSection id="env" title="环境变量">
    <SettingBlock><p className="pf-settings-muted" role="note">环境变量请在电脑上编辑。</p></SettingBlock>
  </SettingsSection>;

  const side = load?.snapshot?.[harness];
  const editable = Boolean(side && !side.error && !disabled);
  async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    try { return await hostJson(path, { method: 'POST', body }); }
    catch (error) {
      if (error instanceof HostError && error.status === 404) throw new NotSupported('此主机版本没有环境变量设置，请先升级主机。');
      retry();
      throw error;
    }
  }
  async function write(action: 'set' | 'delete', name: string, value?: string) {
    const data = await post({ action, harness, name, ...(value === undefined ? {} : { value }), version: side!.version });
    setShown(({ [name]: _, ...rest }) => rest);
    setLoad({ snapshot: readHarnessEnv(data) });
  }
  async function toggle(name: string) {
    setRevealError('');
    if (Object.hasOwn(shown, name)) {
      setShown(({ [name]: _, ...rest }) => rest);
      return;
    }
    try {
      const data = await post({ action: 'reveal', harness, name });
      setShown(previous => ({ ...previous, [name]: data.value as string }));
    } catch (error) { setRevealError(errorText(error)); }
  }
  async function remove(name: string) {
    setBusy(true);
    setRemoveError('');
    try {
      await write('delete', name);
      setRemoving(undefined);
    } catch (error) { setRemoveError(errorText(error)); }
    finally { setBusy(false); }
  }
  const names = new Set(side?.rows.map(row => row.name));
  const full = (side?.rows.length ?? 0) >= maxEntries;

  return <SettingsSection id="env" title="环境变量" className="pf-settings-harness-env" actions={<HelpTip>{help}</HelpTip>}>
    <SettingBlock><p className="pf-settings-muted" role="note">这些值对 {label} 的所有会话和步骤可见，包括密钥。</p></SettingBlock>
    {!load ? <SettingBlock><ReadState loading what="环境变量" /></SettingBlock>
      : load.unsupported ? <SettingBlock><Empty>此主机版本没有环境变量设置，请先升级主机。</Empty></SettingBlock> : <>
        {load.error && <SettingBlock><ReadState error="无法读取环境变量。" detail={load.error} onRetry={retry} /></SettingBlock>}
        {side?.error && <SettingBlock><div className="pf-settings-env-broken">
          <p className="pf-settings-error" role="alert">{harness === 'claude' ? '无法读取 ~/.claude/settings.json' : '无法读取主机保存的 Pi 环境变量'}：{side.error}
            此页不会改动这个文件，请先修好它。</p>
          <Button size="small" onClick={retry}>重新读取</Button>
        </div></SettingBlock>}
        {side && !side.error && (side.rows.length ? <ul className="pf-settings-env-list" aria-label={`${label} 环境变量`}>
          {side.rows.map(row => <li key={row.name} className="pf-settings-env-row" data-env={row.name}>
            {row.managed ? <SettingRow label={<code>{row.name}</code>}>
              <StatusBadge label={managedLabel[row.managed]} />
              {row.managed === 'reserved' && editable && <Button size="small" aria-label={`删除 ${row.name}`}
                onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>}
            </SettingRow> : row.value !== undefined ? <SettingRow label={<code>{row.name}</code>}>
              <InlineField layout="bare" value={row.value} label={row.name} mono trim={false} validate={valueProblem}
                onSave={editable ? value => write('set', row.name, value) : undefined} />
              {editable && <Button size="small" aria-label={`删除 ${row.name}`}
                onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>}
            </SettingRow> : <>
              <SettingRow label={<code>{row.name}</code>}>
                <InlineSecret layout="bare" configured label={row.name} trim={false} validate={valueProblem} placeholder="••••••••"
                  onSave={editable ? value => write('set', row.name, value) : undefined} />
                <Button size="small" aria-label={`${Object.hasOwn(shown, row.name) ? '隐藏' : '显示'} ${row.name}`}
                  aria-pressed={Object.hasOwn(shown, row.name)} disabled={disabled} onClick={() => void toggle(row.name)}>
                  {Object.hasOwn(shown, row.name) ? '隐藏' : '显示'}</Button>
                {editable && <Button size="small" aria-label={`删除 ${row.name}`}
                  onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>}
              </SettingRow>
              {Object.hasOwn(shown, row.name) && <SettingBlock><code className="pf-settings-env-value">{shown[row.name]}</code></SettingBlock>}
            </>}
          </li>)}
        </ul> : <SettingBlock><Empty>还没有环境变量。</Empty></SettingBlock>)}
        {revealError && <SettingBlock><p className="pf-settings-error" role="alert">{revealError}</p></SettingBlock>}
        {editable && (full ? <SettingBlock><p className="pf-settings-muted" role="note">每个 Harness 最多 {maxEntries} 个环境变量。</p></SettingBlock>
          : <SettingBlock><InlineAdd<{ name: string; value: string }> label="添加变量" groupLabel="新环境变量" values={{ name: '', value: '' }}
            validate={draft => names.has(draft.name.trim()) ? `已有 ${draft.name.trim()}，请直接修改它的值。` : undefined}
            onSave={draft => write('set', draft.name.trim(), draft.value)}>
            <GroupField name="name" label="变量名" layout="stack" mono maxLength={128} validate={nameProblem} placeholder="例如 HTTPS_PROXY" />
            <NewValue />
          </InlineAdd></SettingBlock>)}
      </>}
    {removing && <ConfirmDialog title={`删除 ${removing}？`} danger busy={busy} confirmLabel="删除"
      message={<>删除后，新开的 {label} 会话和步骤不再带这个变量。{removeError && <span className="pf-settings-error" role="alert">{removeError}</span>}</>}
      onConfirm={() => void remove(removing)} onCancel={() => setRemoving(undefined)} />}
  </SettingsSection>;
}
