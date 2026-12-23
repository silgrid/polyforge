import { useContext } from 'react';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import { Button, Empty, HelpTip, PageBody, PageHead, SettingBlock, SettingsSection } from '@polyforge/ui/kit/components';
import '../feedback/feedback.css';

/**
 * The signed-in user's own issues on GitHub, where a report's state lives. Keep in step with pf-core feedback MY_ISSUES_URL
 * and the desktop's feedbackMyIssuesUrl (the page bundle imports neither).
 */
const feedbackMyIssuesUrl = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

/**
 * 设置 › 帮助与反馈: 「反馈问题」 opens the dialog with nothing preselected; 「我的反馈」 is the user's own issues on GitHub,
 * where their state lives.
 */
export function SettingsFeedback({ connected }: { connected: boolean }) {
  const feedback = useContext(FeedbackContext);
  const head = <PageHead title="帮助与反馈" description="把遇到的问题或建议提交到 GitHub，发给 polyforge 维护者。" />;
  if (!connected) return <PageBody>{head}<Empty>连接主机后可以反馈问题。</Empty></PageBody>;
  return <PageBody>
    {head}
    <SettingsSection title="反馈问题" actions={<HelpTip label="反馈说明">提交前可逐项删掉不想附带的内容；内容会公开。</HelpTip>}>
      {feedback && <SettingBlock><Button kind="primary" size="small" onClick={() => feedback({})}>反馈问题</Button></SettingBlock>}
    </SettingsSection>
    <SettingsSection title="我的反馈">
      <SettingBlock><a className="feedback-entry" href={feedbackMyIssuesUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看我的 issue</a></SettingBlock>
    </SettingsSection>
  </PageBody>;
}
