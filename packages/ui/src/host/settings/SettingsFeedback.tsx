import { useContext, useState } from 'react';
import { FeedbackContext, usePhone } from '@polyforge/ui/kit/browser';
import { Button, Empty, ObjectPage, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import '../feedback/feedback.css';

/**
 * The signed-in user's own issues on GitHub, where a report's state lives. Keep in step with pf-core feedback MY_ISSUES_URL
 * and the desktop's feedbackMyIssuesUrl (the page bundle imports neither).
 */
const feedbackMyIssuesUrl = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

/**
 * 设置 › 帮助与反馈: 「反馈问题」 opens the dialog with nothing preselected, on a desktop with what was typed here (what
 * goes public shows there); 「我的反馈」 is the user's own issues on GitHub,
 * where their state lives.
 */
export function SettingsFeedback({ connected }: { connected: boolean }) {
  const feedback = useContext(FeedbackContext);
  const phone = usePhone();
  const [summary, setSummary] = useState('');
  const head = { title: '帮助与反馈', description: '把遇到的问题或建议提交到 GitHub，发给 polyforge 维护者。' };
  if (!connected) return <ObjectPage {...head}><Empty>连接主机后可以反馈问题。</Empty></ObjectPage>;
  if (!phone) return <ObjectPage {...head}>
    {feedback && <SettingsSection title="反馈问题" className="pf-set-untitled">
      <SettingBlock><textarea className="pf-inline-input" rows={4} aria-label="遇到什么问题" placeholder="遇到什么问题？" maxLength={4000}
        value={summary} onChange={event => setSummary(event.target.value)} /></SettingBlock>
      <SettingRow label=""><Button kind="primary" size="small" disabled={!summary.trim()} onClick={() => feedback({ summary: summary.trim() })}>提交</Button></SettingRow>
    </SettingsSection>}
    <SettingsSection title="我的反馈" className="pf-set-untitled">
      <SettingRow label="我的反馈"><a className="feedback-entry" href={feedbackMyIssuesUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看</a></SettingRow>
    </SettingsSection>
  </ObjectPage>;
  return <ObjectPage {...head}>
    <SettingsSection title="反馈问题" help="提交前可逐项删掉不想附带的内容；内容会公开。">
      {feedback && <SettingBlock><Button kind="primary" size="small" onClick={() => feedback({})}>反馈问题</Button></SettingBlock>}
    </SettingsSection>
    <SettingsSection title="我的反馈">
      <SettingBlock><a className="feedback-entry" href={feedbackMyIssuesUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看我的 issue</a></SettingBlock>
    </SettingsSection>
  </ObjectPage>;
}
