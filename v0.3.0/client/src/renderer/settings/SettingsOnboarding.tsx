import { useId, useLayoutEffect, useRef } from 'react';
import { Button, Icon } from './ui.tsx';
import '../settings-view.css';

type Step = 'workstation' | 'connection' | 'session';

export type SettingsOnboardingProps = {
  open: boolean;
  onClose: () => void;
  theme?: 'light' | 'dark';
  /** Completion App already knows. A missing entry shows no mark. */
  progress?: Partial<Record<Step, boolean>>;
  /** Each action runs after the guide closes. A missing action disables its step. */
  onOpenWorkstation?: () => void;
  onManageConnections?: () => void;
  onNewSession?: () => void;
};

const steps = [
  { id: 'workstation', icon: 'computer', title: '连接工作站', hint: '在本机或远端运行 Agent，凭据留在所选工作站。', action: '添加或切换工作站' },
  { id: 'connection', icon: 'key', title: '连接账号或 API', hint: '为 Pi 或 Claude Code 准备一个可用的连接。', action: '管理连接' },
  { id: 'session', icon: 'spark', title: '打开第一个会话', hint: '选择项目、Agent 和模型，检查能否开始对话。', action: '新建会话' },
] as const;

/** The three-step first-use guide. Keep it mounted and toggle open, like SettingsView. */
export function SettingsOnboarding(props: SettingsOnboardingProps) {
  return props.open ? <OnboardingDialog {...props} /> : null;
}

function OnboardingDialog({ onClose, theme, progress, onOpenWorkstation, onManageConnections, onNewSession }: SettingsOnboardingProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const actions: Record<Step, (() => void) | undefined> = { workstation: onOpenWorkstation, connection: onManageConnections, session: onNewSession };

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  return <dialog ref={dialog} className="pf-settings pf-settings-onboarding" data-theme={theme} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="pf-settings-head">
      <h2 id={titleId}><Icon name="spark" />首次使用</h2>
      <Button icon="close" kind="icon" aria-label="关闭引导" onClick={onClose} />
    </header>
    <div className="pf-settings-onboarding-body">
      <p className="pf-settings-muted">按顺序完成三项设置，就可以开始工作。</p>
      <ol className="pf-settings-onboarding-steps">
        {steps.map(({ id, icon, title, hint, action }, index) => {
          const run = actions[id];
          const done = progress?.[id];
          return <li key={id} data-done={done || undefined}>
            <span className="pf-settings-tile"><Icon name={icon} /></span>
            <div className="pf-settings-grow">
              <h3>{index + 1}. {title}{done === true && <span className="pf-settings-badge" data-tone="green">已完成</span>}</h3>
              <p className="pf-settings-muted">{hint}</p>
            </div>
            <Button icon="arrow" disabled={!run} onClick={() => { onClose(); run?.(); }}>{action}</Button>
          </li>;
        })}
      </ol>
    </div>
    <footer className="pf-settings-footer"><Button kind="primary" onClick={onClose}>完成</Button></footer>
  </dialog>;
}
