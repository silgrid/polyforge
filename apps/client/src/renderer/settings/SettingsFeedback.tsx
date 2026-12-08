import { useCallback, useContext, useEffect, useState } from 'react';
import { FeedbackContext } from '../feedback/context.ts';
import { feedbackState, readFeedbackList } from '../feedback/feedback-client.ts';
import type { FeedbackList } from '../feedback/feedback-client.ts';
import { dateMinute } from '../format.ts';
import { Button, Empty, Help, PageHead, ReadState, Section } from './ui.tsx';
import '../feedback/feedback.css';

/**
 * 设置 › 帮助与反馈: 「反馈问题」 opens the dialog with nothing preselected; 「我的反馈」 lists this host's reports with the
 * state the maintainers' intake reports now (read again by 「刷新」).
 */
export function SettingsFeedback({ connected }: { connected: boolean }) {
  const feedback = useContext(FeedbackContext);
  const [read, setRead] = useState<{ value?: FeedbackList; error?: string; detail?: string; loading?: boolean }>({ loading: true });
  const [revision, setRevision] = useState(0);
  const again = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => {
    if (!connected) return;
    let current = true;
    setRead(previous => ({ ...previous, loading: !previous.value }));
    readFeedbackList().then(value => { if (current) setRead({ value }); },
      failure => { if (current) setRead({ error: failure instanceof Error ? failure.message : '无法读取我的反馈。', detail: (failure as { detail?: string }).detail }); });
    return () => { current = false; };
  }, [connected, revision]);

  const head = <PageHead title="帮助与反馈" description="把遇到的问题或建议发给 polyforge 维护者，并查看处理状态。" />;
  if (!connected) return <>{head}<Empty>连接主机后可以反馈问题。</Empty></>;
  const reports = read.value?.reports ?? [];
  return <>
    {head}
    <Section title="反馈问题">
      <Help>发送前会逐项给你看要附带的内容，可以删掉不想发的。</Help>
      {feedback && <div><Button kind="primary" size="small" onClick={() => feedback({})}>反馈问题</Button></div>}
    </Section>
    <Section title="我的反馈" actions={<Button size="small" onClick={again}>刷新</Button>}>
      <ReadState loading={read.loading} error={read.error} detail={read.detail} onRetry={again} what="我的反馈" />
      {read.value && (reports.length ? <ul className="feedback-reports" aria-label="我的反馈">
        {reports.map(row => <li key={row.id} className="feedback-report">
          <span>{row.summary}</span>
          <small>{[dateMinute(row.created_at), feedbackState(row), row.work_item_slug,
            row.state === 'wontfix' ? row.reason : undefined,
            row.state === 'queued' || row.state === 'rejected' ? row.error : undefined].filter(Boolean).join(' · ')}</small>
        </li>)}
      </ul> : <Empty>还没有从这台主机发出的反馈。</Empty>)}
      {read.value && read.value.unreachable.length > 0 && <Help>暂时问不到反馈入口，列表里的状态可能不是最新的。</Help>}
    </Section>
  </>;
}
