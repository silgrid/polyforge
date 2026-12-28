import { useEffect, useRef, useState } from 'react';
import { errorText, harnessLabel } from '@polyforge/contract';
import { CopyButton } from '../../kit/CopyButton.tsx';
import { hostJson } from '../../kit/host-login.ts';
import { usePhone } from '../../kit/mobile-shell.ts';
import { ConfirmDialog } from '../../kit/ui/index.ts';
import { GroupField, GroupSelect, useInlineGroup } from '../../kit/settings/inline.tsx';
import { AddRow, FoldRow, RemoveButton } from '../../kit/settings/rows.tsx';
import { Empty, ReadState, StatusBadge } from '../../kit/settings/ui.tsx';
import type { BadgeTone } from '../../kit/settings/ui.tsx';
import { ScrollList, SettingBlock, SettingsSection } from '@polyforge/ui/kit/components';
import { useHarnessRead } from '../harness-read.ts';
import './settings-harness-mcp.css';

type McpServer = { name: string; address: string };
type McpState = 'connected' | 'sign-in' | 'disabled' | 'failed';
type CheckedServer = McpServer & { state: McpState; signIn?: string };
type NewServer = { name: string; kind: string; target: string; secrets: string };
type Check = { busy: boolean; servers: CheckedServer[]; error?: string };

const stateLabels: Record<McpState, { label: string; tone?: BadgeTone }> = {
  connected: { label: '已连接', tone: 'green' }, 'sign-in': { label: '需要登录', tone: 'amber' },
  disabled: { label: '已停用' }, failed: { label: '没连上', tone: 'red' },
};
const serversOf = (value: unknown) => (value as { servers: McpServer[] }).servers;
const required = (what: string) => (value: string) => value.trim() ? undefined : `请输入${what}。`;
const urlProblem = (value: string) => /^https?:\/\//i.test(value.trim()) ? undefined : '网址要以 http:// 或 https:// 开头';

function NewServerFields() {
  const { draft } = useInlineGroup<NewServer>();
  const web = draft.kind === 'url';
  return <>
    <GroupField name="name" label="名称" mono validate={required('名称')} placeholder="docs" />
    <GroupSelect name="kind" label="类型" options={[{ value: 'url', label: '网址' }, { value: 'command', label: '命令' }]} />
    <GroupField key={draft.kind} name="target" label={web ? '网址' : '命令'} mono validate={web ? urlProblem : required('命令')}
      placeholder={web ? 'https://example.com/mcp' : 'npx -y @scope/server'} />
    <div className="pf-mcp-secrets" onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation(); }}>
      <GroupField name="secrets" label="密钥（可不填，每行一个）" multiline mono
        placeholder={web ? '请求头，例如 Authorization: Bearer …' : '环境变量，例如 API_KEY=…'} />
    </div>
  </>;
}

const SignIn = ({ name, command }: { name: string; command: string }) => <span className="pf-mcp-sign-in">
  在终端里运行 <code>{command}</code> <CopyButton className="pf-set-link" title={`复制 ${name} 的登录命令`} text={command} />
  {!command.includes(' mcp login ') && `，进去后输入 /mcp，选 ${name} 登录。`}
</span>;

export function HarnessMcp({ harness, active, disabled }: { harness: 'pi' | 'claude'; active: boolean; disabled: boolean }) {
  const phone = usePhone();
  const path = `/api/settings/harness-mcp/${harness}`;
  const { load, setLoad, retry } = useHarnessRead(path, serversOf, active);
  const [checked, setChecked] = useState<Check>({ busy: false, servers: [] });
  const latest = useRef(0);
  const [removing, setRemoving] = useState<{ name: string; busy?: boolean; error?: string }>();
  const post = (body: Record<string, unknown>) => hostJson(path, { method: 'POST', body });
  async function check() {
    const turn = ++latest.current;
    setChecked(({ servers }) => ({ busy: true, servers }));
    try {
      const servers = (await post({ action: 'check' })).servers as CheckedServer[];
      if (turn !== latest.current) return;
      setLoad({ snapshot: servers });
      setChecked({ busy: false, servers });
    } catch (error) { if (turn === latest.current) setChecked({ busy: false, servers: [], error: errorText(error) }); }
  }
  useEffect(() => { if (active && !phone) void check(); }, [active, phone]);
  async function remove(name: string) {
    setRemoving({ name, busy: true });
    try {
      setLoad({ snapshot: serversOf(await post({ action: 'remove', name })) });
      setRemoving(undefined);
    } catch (error) { setRemoving({ name, error: errorText(error) }); }
  }
  if (phone) return <SettingsSection id="mcp" title="MCP" className="pf-set-untitled">
    <SettingBlock><p className="pf-settings-muted" role="note">MCP 请在电脑上设置。</p></SettingBlock>
  </SettingsSection>;

  const label = harnessLabel(harness);
  const servers = load?.snapshot;
  const states = new Map(checked.servers.map(row => [row.name, row]));
  const badge = (name: string) => {
    const state = states.get(name)?.state;
    return state ? <StatusBadge {...stateLabels[state]} /> : checked.busy && <StatusBadge label="正在检查…" />;
  };
  const failed = servers?.some(({ name }) => states.get(name)?.state === 'failed');
  return <><SettingsSection id="mcp" title="MCP" className="pf-set-untitled">
    {!load ? <SettingBlock><ReadState loading what="MCP" /></SettingBlock> : <>
      {load.error && <SettingBlock><ReadState error="无法读取 MCP。" detail={load.error} onRetry={retry} /></SettingBlock>}
      {servers && (servers.length ? <ScrollList tall>
        {servers.map(({ name, address }) => {
          const signIn = states.get(name)?.signIn;
          return <FoldRow key={name} role="group" aria-label={name} name={name}
            note={<>{address}{signIn && <SignIn name={name} command={signIn} />}</>}
            control={<>{badge(name)}<RemoveButton label={`删除 ${name}`} disabled={disabled} onClick={() => setRemoving({ name })} /></>} />;
        })}
      </ScrollList> : <SettingBlock><Empty>还没有 MCP。</Empty></SettingBlock>)}
      {checked.error && <SettingBlock><p className="pf-settings-error" role="alert">没能检查连接状态：{checked.error}</p></SettingBlock>}
      {failed && <SettingBlock><p className="pf-settings-muted" role="note">没连上的，原因在终端里看：<code>{harness} mcp list</code></p></SettingBlock>}
      {servers && <div className="pf-add-bar">
        <AddRow<NewServer> label="添加 MCP" groupLabel="新 MCP" disabled={disabled} values={{ name: '', kind: 'url', target: '', secrets: '' }}
          validate={draft => servers.some(row => row.name === draft.name.trim()) ? `已有 ${draft.name.trim()}，要先删掉它再加。` : undefined}
          onSave={async ({ name, kind, target, secrets }) => {
            setLoad({ snapshot: serversOf(await post({ action: 'add', name: name.trim(), [kind]: target.trim(), secrets })) });
            void check();
          }}>
          <NewServerFields />
        </AddRow>
        {servers.length > 0 && <div className="pf-set-row"><button type="button" className="pf-set-link" disabled={disabled || checked.busy}
          onClick={() => void check()}>重新检查</button></div>}
      </div>}
    </>}
    {removing && <ConfirmDialog title={`删除 ${removing.name}？`} danger busy={removing.busy} confirmLabel="删除"
      message={<>从 {label} 自己的配置里删掉，终端里也不再有它。{removing.error && <span className="pf-settings-error" role="alert">{removing.error}</span>}</>}
      onConfirm={() => void remove(removing.name)} onCancel={() => setRemoving(undefined)} />}
  </SettingsSection><p className="pf-settings-muted" role="note">只列对所有项目生效的。对新会话生效，运行中的会话要重开。</p></>;
}
