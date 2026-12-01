import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, ConfirmDialog, Dialog, Field, toast, ToastHost, useDocumentTheme } from '../src/renderer/ui/index.ts';
import '../src/renderer/style.css';
import '../src/renderer/desktop-surfaces.css';

// The shared desktop components on their own. `?theme=dark` starts dark; `?open=add-project|confirm|toast` opens one at load.
// Every close a dialog reports is appended to window.uiEvents, so a test can count them.
const params = new URLSearchParams(location.search);
const events: string[] = [];
Object.assign(window, { uiEvents: events });
type Open = 'add-project' | 'confirm' | 'about' | undefined;

function Fixture() {
  const [theme, setTheme] = useState<'light' | 'dark'>(params.get('theme') === 'dark' ? 'dark' : 'light');
  const initial = params.get('open');
  const [open, setOpen] = useState<Open>(initial === 'add-project' || initial === 'confirm' ? initial : undefined);
  const [danger, setDanger] = useState(params.has('danger'));
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  useDocumentTheme(theme);
  useEffect(() => { if (initial === 'toast') toast('消息已复制'); }, [initial]);
  const close = (reason: string) => { events.push(reason); setOpen(undefined); };

  const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } as const;
  return <main style={{ display: 'grid', alignContent: 'start', gap: 12, minHeight: '100dvh', padding: 24 }}>
    <h1>桌面公共层</h1>
    <div style={row}>
      <Button onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>切换主题</Button>
      <Button kind="primary" onClick={() => setOpen('add-project')}>新增项目</Button>
      <Button onClick={() => { setDanger(false); setSlow(false); setOpen('confirm'); }}>重置原型</Button>
      <Button onClick={() => { setDanger(true); setSlow(true); setOpen('confirm'); }}>移除 Cell</Button>
      <Button onClick={() => setOpen('about')}>关于</Button>
      <Button kind="plain" onClick={() => toast('消息已复制')}>复制消息</Button>
      <Button kind="plain" onClick={() => toast('工作站拒绝了请求。', { tone: 'error', durationMs: 800 })}>触发错误</Button>
    </div>
    <div style={row} aria-label="按钮种类">
      <Button kind="primary">主要</Button>
      <Button>次要</Button>
      <Button kind="plain">无边框</Button>
      <Button kind="icon" aria-label="图标按钮">×</Button>
      <Button kind="danger">删除</Button>
      <Button kind="primary" size="small">小号主要</Button>
      <Button size="small">小号次要</Button>
      <Button disabled>不可用</Button>
    </div>
    <div style={{ ...row, alignItems: 'start' }}>
      <select aria-label="原生下拉"><option>polyforge</option><option>sandbox</option></select>
      <Field label="会话名称" hint="最多 40 个字。"><input placeholder="新会话" /></Field>
      <div className="desktop-menu" role="menu" aria-label="Effort" style={{ width: 180 }}>
        {['低', '中', '高'].map(level => <button key={level} role="menuitemradio" aria-checked={level === '中'}>{level}</button>)}
      </div>
    </div>

    {open === 'add-project' && <AddProject onClose={close} />}
    {open === 'confirm' && <ConfirmDialog title={danger ? '移除 Cell lab？' : '重置原型？'}
      message={danger ? <ul><li>停止这个 Cell。</li><li>删除它的本机配置文件。</li></ul> : '本次演示中的输入和选择将恢复到初始状态。'}
      confirmLabel={danger ? '确认移除' : '重置'} danger={danger} busy={busy}
      onCancel={() => close('confirm:cancel')}
      onConfirm={() => {
        if (!slow) { close('confirm:ok'); toast('已重置'); return; }
        setBusy(true);
        setTimeout(() => { setBusy(false); close('confirm:ok'); toast('已移除 Cell lab'); }, 600);
      }} />}
    {open === 'about' && <Dialog size="small" title="关于" onClose={() => close('about:close')}
      footer={<Button kind="primary" onClick={() => close('about:done')}>完成</Button>}>
      <p>Polyforge Client 0.3.0</p>
      <Button onClick={() => toast('版本号已复制')}>复制版本号</Button>
    </Dialog>}
    <ToastHost />
  </main>;
}

function AddProject({ onClose }: { onClose: (reason: string) => void }) {
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [error, setError] = useState('');
  return <Dialog title="新增项目" onClose={() => onClose('add-project:close')} onSubmit={() => {
    if (!name.trim()) { setError('请填写项目名称。'); return; }
    onClose('add-project:submit');
    toast(`已添加项目 ${name.trim()}`);
  }} footer={<>
    <Button onClick={() => onClose('add-project:cancel')}>取消</Button>
    <Button kind="primary" type="submit">添加</Button>
  </>}>
    <Field label="项目名称" error={error || undefined}>
      <input value={name} placeholder="例如 原型验证" onChange={event => { setName(event.target.value); setError(''); }} />
    </Field>
    <Field label="工作目录">
      <input value={directory} placeholder="/workspace/demo" onChange={event => setDirectory(event.target.value)} />
    </Field>
  </Dialog>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
