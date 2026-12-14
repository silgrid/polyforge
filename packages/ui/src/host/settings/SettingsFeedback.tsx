import { useContext } from 'react';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import { Button, Empty, Help, PageHead, Section } from '@polyforge/ui/kit/components';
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
  if (!connected) return <>{head}<Empty>连接主机后可以反馈问题。</Empty></>;
  return <>
    {head}
    <Section title="反馈问题">
      <Help>提交前会逐项给你看要附带的内容，可以删掉不想发的。将公开发布到 GitHub。</Help>
      {feedback && <div><Button kind="primary" size="small" onClick={() => feedback({})}>反馈问题</Button></div>}
    </Section>
    <Section title="我的反馈">
      <Help>你提交过的反馈就是你在 GitHub 上开的 issue，处理进度也在那里。</Help>
      <div><a className="feedback-entry" href={feedbackMyIssuesUrl} target="_blank" rel="noopener noreferrer">在 GitHub 查看我的 issue</a></div>
    </Section>
  </>;
}
