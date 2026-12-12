import { useEffect, useState } from 'react';
import { secretLikeName } from '../../../../../packages/contract/src/index.ts';
import { errorText, harnessLabel } from '../../../../../packages/contract/src/index.ts';
import type { Harness } from '../../../../../packages/contract/src/index.ts';
import { object } from '../../../../../packages/contract/src/index.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import { usePhone } from '../mobile-shell.ts';
import { ConfirmDialog } from '../ui/index.ts';
import { GroupField, GroupSecret, InlineAdd, InlineField, InlineSecret, useInlineGroup } from './inline.tsx';
import { Button, Help, LearnMore, ReadState, Section, StatusBadge } from './ui.tsx';
import './settings-harness-env.css';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › Harness › Pi / Claude Code › 环境变量 (polyforge#326): the variables every process of that harness the host starts
 * carries, for the whole host, from the host's /api/settings/harness-env (workstation/service/harness-env.ts; the shapes
 * are its answers as the page reads them, kept in step by client/test/settings-harness-env.spec.ts and the service's
 * harness-env.test.ts).
 *
 * GET → { claude: side, pi: side }, side { version, rows: [{ name, managed?, value? }], error? } — a plain variable's value
 * comes with it. POST one entry: { action: 'set' | 'delete', harness, name, value?, version } → the read after it;
 * { action: 'reveal', harness, name } → { value }. A plain value shows and is edited in plain text; a row without one (its
 * name looks like a secret, secretLikeName) shows masked, 「显示」 reads it once, and leaving the tab masks it again; the
 * add form's value field follows the typed name by the same rule. A row the gateway (授权状态) owns, or a Claude sign-in the owner wrote by hand (授权状态 leaves that file to the
 * owner), has no button; a name polyforge sets that a hand edit put there may only be deleted. A phone only says where
 * to edit them (owner 12-06).
 */

type Managed = 'gateway' | 'signin' | 'reserved';
const managedKinds: readonly unknown[] = ['gateway', 'signin', 'reserved'];
type EnvRow = { name: string; managed?: Managed; value?: string };
type EnvSide = { version: string; rows: EnvRow[]; error?: string };
export type HarnessEnvSnapshot = Record<Harness, EnvSide>;

const path = '/api/settings/harness-env';
const maxEntries = 64;
const maxValueBytes = 8 * 1024;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
class NotSupported extends Error {}

function readSide(value: unknown): EnvSide | undefined {
  const side = object(value);
  if (!side || typeof side.version !== 'string' || !Array.isArray(side.rows)) return;
  const rows = side.rows.map(object);
  if (!rows.every(row => typeof row?.name === 'string' && (row.managed === undefined || managedKinds.includes(row.managed)) &&
      (row.value === undefined || typeof row.value === 'string'))) return;
  return { version: side.version, rows: rows.map(row => ({ name: row!.name as string, ...(row!.managed ? { managed: row!.managed as Managed } : {}),
    ...(typeof row!.value === 'string' ? { value: row!.value } : {}) })),
    ...(typeof side.error === 'string' ? { error: side.error } : {}) };
}

export function readHarnessEnv(value: unknown): HarnessEnvSnapshot {
  const data = object(value);
  const claude = readSide(data?.claude);
  const pi = readSide(data?.pi);
  if (!claude || !pi) throw new Error('主机返回了无效的环境变量设置。');
  return { claude, pi };
}

const nameProblem = (value: string) => !value.trim() ? '请输入变量名。'
  : namePattern.test(value.trim()) ? undefined : '变量名只能包含字母、数字和下划线，不能以数字开头。';
const valueProblem = (value: string) => value.includes('\0') || new TextEncoder().encode(value).length > maxValueBytes
  ? '变量值不能包含空字符，最长 8 KiB。' : undefined;

/** The add form's value field: plain text, masked once the typed name looks like a secret. */
function NewValue() {
  const { draft } = useInlineGroup<{ name: string; value: string }>();
  return secretLikeName(draft.name.trim())
    ? <GroupSecret name="value" configured={false} label="值" layout="row" trim={false} validate={valueProblem} placeholder="值" />
    : <GroupField name="value" label="值" layout="row" mono trim={false} validate={valueProblem} placeholder="值" />;
}

const managedLabel: Record<Managed, string> = { gateway: '由「授权状态」的网关管理',
  signin: '认证变量：在「授权状态」或直接在 settings.json 里管理', reserved: '由 polyforge 设置，不能在这里修改' };

/**
 * A Harness's 环境变量 tab: one read each time it shows (a desktop's; a phone reads nothing), then the list with its
 * values masked, each editable in place, revealed once on 「显示」 and deleted after a confirmation, and 「添加变量」.
 * A write that is refused reads the list again, so the next one carries the file's current version.
 */
export function HarnessEnv({ harness, active, disabled }: { harness: Harness; active: boolean; disabled: boolean }) {
  const phone = usePhone();
  const [load, setLoad] = useState<{ snapshot?: HarnessEnvSnapshot; error?: string; unsupported?: boolean }>();
  // Counts reads asked for: 「重试」, and every refused write.
  const [revision, setRevision] = useState(0);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [revealError, setRevealError] = useState('');
  const [removing, setRemoving] = useState<string>();
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => setRevision(value => value + 1));
  useEffect(() => {
    if (!active || phone) return;
    const controller = new AbortController();
    hostJson(path, { signal: controller.signal }).then(data => setLoad({ snapshot: readHarnessEnv(data) }), error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setLoad(previous => error instanceof HostError && error.status === 404 ? { unsupported: true }
        : { snapshot: previous?.snapshot, error: errorText(error) });
    });
    return () => controller.abort();
  }, [active, phone, revision, lost]);
  // Another Harness's list shows, or the tab is left: what was revealed hides again and leaves the page.
  useEffect(() => { setShown({}); setRevealError(''); }, [harness, active]);
  const label = harnessLabel(harness);
  if (phone) return <Section id="env" title="环境变量" scope="host"><Help>环境变量请在电脑上编辑。</Help></Section>;

  const side = load?.snapshot?.[harness];
  const editable = Boolean(side && !side.error && !disabled);
  async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    try { return await hostJson(path, { method: 'POST', body }); }
    catch (error) {
      if (error instanceof HostError && error.status === 404) throw new NotSupported('此主机版本没有环境变量设置，请先升级主机。');
      setRevision(value => value + 1);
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
      if (typeof data.value !== 'string') throw new Error('主机返回了无效的变量值。');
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

  return <Section id="env" title="环境变量" scope="host" className="pf-settings-harness-env">
    <Help>{harness === 'claude'
      ? '写在 Claude Code 自己的 ~/.claude/settings.json 的 env 里，在终端里直接运行 claude 也生效。'
      : 'Pi 没有自己的环境变量配置：由主机启动 Pi 时带上，在终端里直接运行 pi 不带这些变量。'}
      新开的会话和新派发的步骤生效，运行中的会话重开后生效。</Help>
    <p className="pf-settings-muted" role="note">这些值对 {label} 的所有会话和步骤可见，包括密钥。</p>
    {!load ? <ReadState loading what="环境变量" />
      : load.unsupported ? <Help>此主机版本没有环境变量设置，请先升级主机。</Help> : <>
        <ReadState error={load.error && '无法读取环境变量。'} detail={load.error} onRetry={() => setRevision(value => value + 1)} />
        {side?.error && <div className="pf-settings-env-broken">
          <p className="pf-settings-error" role="alert">{harness === 'claude' ? '无法读取 ~/.claude/settings.json' : '无法读取主机保存的 Pi 环境变量'}：{side.error}
            此页不会改动这个文件，请先修好它。</p>
          <Button size="small" onClick={() => setRevision(value => value + 1)}>重新读取</Button>
        </div>}
        {side && !side.error && (side.rows.length ? <ul className="pf-settings-env-list" aria-label={`${label} 环境变量`}>
          {side.rows.map(row => <li key={row.name} className="pf-settings-card pf-settings-env-row" data-env={row.name}>
            {row.managed ? <div className="pf-settings-env-managed">
              <code>{row.name}</code><StatusBadge label={managedLabel[row.managed]} />
              {row.managed === 'reserved' && editable && <Button size="small" aria-label={`删除 ${row.name}`}
                onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>}
            </div> : row.value !== undefined ? <>
              <InlineField value={row.value} label={row.name} mono trim={false} validate={valueProblem}
                onSave={editable ? value => write('set', row.name, value) : undefined} />
              {editable && <div className="pf-settings-env-actions">
                <Button size="small" aria-label={`删除 ${row.name}`}
                  onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>
              </div>}
            </> : <>
              <InlineSecret configured label={row.name} trim={false} validate={valueProblem} placeholder="••••••••"
                description={Object.hasOwn(shown, row.name) ? <code className="pf-settings-env-value">{shown[row.name]}</code> : undefined}
                onSave={editable ? value => write('set', row.name, value) : undefined} />
              <div className="pf-settings-env-actions">
                <Button size="small" aria-label={`${Object.hasOwn(shown, row.name) ? '隐藏' : '显示'} ${row.name}`}
                  aria-pressed={Object.hasOwn(shown, row.name)} disabled={disabled} onClick={() => void toggle(row.name)}>
                  {Object.hasOwn(shown, row.name) ? '隐藏' : '显示'}</Button>
                {editable && <Button size="small" aria-label={`删除 ${row.name}`}
                  onClick={() => { setRemoveError(''); setRemoving(row.name); }}>删除</Button>}
              </div>
            </>}
          </li>)}
        </ul> : <Help>还没有环境变量。</Help>)}
        {revealError && <p className="pf-settings-error" role="alert">{revealError}</p>}
        {editable && (full ? <Help>每个 Harness 最多 {maxEntries} 个环境变量。</Help>
          : <InlineAdd<{ name: string; value: string }> label="添加变量" groupLabel="新环境变量" values={{ name: '', value: '' }}
            validate={draft => names.has(draft.name.trim()) ? `已有 ${draft.name.trim()}，请直接修改它的值。` : undefined}
            onSave={draft => write('set', draft.name.trim(), draft.value)}>
            <GroupField name="name" label="变量名" layout="row" mono maxLength={128} validate={nameProblem} placeholder="例如 HTTPS_PROXY" />
            <NewValue />
          </InlineAdd>)}
        <LearnMore>名字里含 TOKEN、KEY、SECRET、PASSWORD、PASSWD、CREDENTIAL 或 AUTH 的变量（不分大小写）当作密钥，值默认遮住，点「显示」才读出；其余的直接显示。改值后回车即替换。polyforge 自己设置的变量（PATH、HOME、PF_* 等）不能在这里设置；Claude Code 的认证变量在「授权状态」或直接在 settings.json 里管理。</LearnMore>
      </>}
    {removing && <ConfirmDialog title={`删除 ${removing}？`} danger busy={busy} confirmLabel="删除"
      message={<>删除后，新开的 {label} 会话和步骤不再带这个变量。{removeError && <span className="pf-settings-error" role="alert">{removeError}</span>}</>}
      onConfirm={() => void remove(removing)} onCancel={() => setRemoving(undefined)} />}
  </Section>;
}
