import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { GroupField, GroupSecret, GroupSelect, InlineAdd, InlineChecks, InlineField, InlineGroup, InlineRange, InlineRefusal, InlineSecret,
  InlineSelect, InlineSwitch, SettingRow } from '@polyforge/ui/kit/components';
import { useDocumentTheme } from '@polyforge/ui/kit/components';
import '../src/renderer/style.css';
import '../src/renderer/settings-view.css';

const events: string[] = [];
const control: { fail: boolean; field?: string } = { fail: false };
Object.assign(window, { inlineEvents: events, inlineControl: control });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function write(event: string) {
  await wait(250);
  if (control.fail) {
    const { field } = control;
    control.fail = false;
    control.field = undefined;
    events.push(`refused ${event}`);
    throw field ? new InlineRefusal(`主机拒绝了「${field}」。`, field) : new Error('主机拒绝了这次修改。');
  }
  events.push(event);
}

function Fixture() {
  useDocumentTheme('light');
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('团队网关');
  const [token, setToken] = useState(false);
  const [connection, setConnection] = useState({ address: 'https://gw.example.com/v1', protocol: 'openai-completions', apiKey: '' });
  const [compact, setCompact] = useState(false);
  const [size, setSize] = useState('14');
  const [scale, setScale] = useState(14);
  const [levels, setLevels] = useState<readonly string[]>(['low']);
  const [items, setItems] = useState<string[]>(['alpha']);
  const [limit, setLimit] = useState('4');
  const [taskLimit, setTaskLimit] = useState('2');
  const [stepTimeout, setStepTimeout] = useState('15m');
  const [idleTimeout, setIdleTimeout] = useState('10m');
  const [host, setHost] = useState({ name: '实验室', origin: 'https://lab.example.com', autoOpen: true });
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="pf-settings" aria-label="原地编辑" onCancel={event => { event.preventDefault(); events.push('dialog cancel'); }}>
    <header className="pf-settings-head"><h2>原地编辑</h2></header>
    <div className="pf-settings-content">
      <InlineField label="显示名称" value={name} description="最多 20 个字" maxLength={20}
        validate={value => !value ? '请输入显示名称。' : undefined}
        onSave={async value => { await write(`name=${value}`); setName(value); }} />
      <InlineSecret label="AIHub Token" configured={token} validate={value => !value ? '请输入新的 Token。' : undefined}
        onSave={async value => { await write(`token=${value}`); setToken(true); }} />
      <InlineGroup label="连接" values={connection}
        validate={draft => draft.protocol === 'anthropic-messages' && !draft.address.startsWith('https://') ? 'Anthropic 网关须用 HTTPS。' : undefined}
        onSave={async (draft, changed) => {
          await write(`group ${changed.join(',')} ${draft.address} ${draft.protocol} ${draft.apiKey ? 'key' : 'no-key'}`);
          setConnection({ ...draft, apiKey: '' });
        }}>
        <GroupField name="address" label="接口地址" mono validate={value => /^https?:\/\//.test(value) ? undefined : '请输入 HTTP(S) 地址。'} />
        <GroupSelect name="protocol" label="接口协议" options={[{ value: 'openai-completions', label: 'OpenAI 兼容' },
          { value: 'anthropic-messages', label: 'Anthropic Messages' }]} />
        <GroupSecret name="apiKey" label="API Key" configured />
      </InlineGroup>
      <InlineSwitch label="紧凑列表" description="缩小行高。" checked={compact}
        onChange={async value => { await write(`compact=${value}`); setCompact(value); }} />
      <InlineSelect label="对话字号" value={size} options={['14', '16', '18'].map(value => ({ value, label: `${value} px` }))}
        onChange={async value => { await write(`size=${value}`); setSize(value); }} />
      <InlineRange label="界面字号" value={scale} min={11} max={18} step={1} reset={13}
        onChange={async value => { await write(`scale=${value}`); setScale(value); }} />
      <InlineChecks label="思考档位" values={levels} options={['low', 'medium', 'high'].map(value => ({ value, label: value }))}
        onChange={async value => { await write(`levels=${value.join(',')}`); setLevels(value); }} />
      <ul aria-label="条目">{items.map(item => <li key={item}>{item}</li>)}</ul>
      <InlineAdd label="添加条目" values={{ item: '' }} validate={draft => items.includes(draft.item) ? '此条目已存在。' : undefined}
        onSave={async draft => { await write(`add=${draft.item}`); setItems(list => [...list, draft.item]); }}>
        <GroupField name="item" label="条目名称" validate={value => !value ? '请输入条目名称。' : undefined} />
      </InlineAdd>
      <section className="pf-fixture-host" aria-label="主机">
        <InlineField label="主机名称" value={host.name} onSave={async name => { await write(`host name=${name}`); setHost(saved => ({ ...saved, name })); }} />
        <InlineGroup label="主机连接" values={{ origin: host.origin, key: '' }} onSave={async (draft, changed) => {
          await write(`host ${changed.join(',')}`);
          setHost(saved => ({ ...saved, origin: draft.origin }));
        }}>
          <GroupField name="origin" label="主机地址" layout="row" mono />
          <GroupSecret name="key" label="主机密钥" layout="row" configured trim={false} />
        </InlineGroup>
        <InlineSwitch label="启动时打开" checked={host.autoOpen}
          onChange={async autoOpen => { await write(`host autoOpen=${autoOpen}`); setHost(saved => ({ ...saved, autoOpen })); }} />
      </section>
      <section className="pf-set-card" aria-label="上限">
        <SettingRow label="并发上限">
          <InlineField label="并发上限" layout="bare" inputMode="numeric" value={limit}
            onSave={async next => { await write(`limit=${next}`); setLimit(next); }} />
        </SettingRow>
        <SettingRow label="任务上限">
          <InlineField label="任务上限" layout="bare" inputMode="numeric" value={taskLimit}
            onSave={async next => { await write(`taskLimit=${next}`); setTaskLimit(next); }} />
        </SettingRow>
        <SettingRow label="单步超时" help="每一步最长运行时间。">
          <InlineField label="单步超时" layout="bare" mono value={stepTimeout}
            onSave={async next => { await write(`stepTimeout=${next}`); setStepTimeout(next); }} />
        </SettingRow>
        <SettingRow label="停滞超时" help="长时间无输出时中断。">
          <InlineField label="停滞超时" layout="bare" mono value={idleTimeout}
            onSave={async next => { await write(`idleTimeout=${next}`); setIdleTimeout(next); }} />
        </SettingRow>
      </section>
      <button type="button">外部按钮</button>
    </div>
  </dialog>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
