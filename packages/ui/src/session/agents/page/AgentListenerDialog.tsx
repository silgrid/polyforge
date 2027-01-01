import { useEffect, useId, useState } from 'react';
import {
  DEFAULT_EVENT_TOPIC,
  EVENT_TOPIC_MAX_LENGTH,
  isValidEventTopic,
  randomUuid,
} from '@polyforge/contract';
import type {
  Agent,
  AgentListener,
  AgentListenerRow,
  AutomationsReply,
  Workspace,
} from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Field, useAction } from '@polyforge/ui/kit/components';
import { AgentPlaceFields, useAgentPlace } from './AgentPlaceFields.tsx';

function useDeclaredTopics(): string[] {
  const [topics, setTopics] = useState<string[]>([DEFAULT_EVENT_TOPIC]);
  useEffect(() => {
    const controller = new AbortController();
    hostJson('/api/automations', { signal: controller.signal })
      .then(raw => {
        const reply = raw as AutomationsReply;
        const found = new Set<string>();
        for (const item of reply.automations ?? []) {
          for (const topic of item.topics ?? []) found.add(topic);
        }
        found.add(DEFAULT_EVENT_TOPIC);
        setTopics([...found]);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return topics;
}

export function AgentListenerDialog({
  agent,
  initial,
  existingTopics,
  isReadOnly,
  workspaces,
  onClose,
  onSubmit,
}: {
  agent: Agent;
  initial?: AgentListenerRow;
  existingTopics: readonly string[];
  isReadOnly: boolean;
  workspaces: Workspace[];
  onClose: () => void;
  onSubmit: (listener: AgentListener) => Promise<void>;
}) {
  const onDuty = Boolean(agent.onDuty);
  const place = useAgentPlace(workspaces, onDuty, initial);
  const [topic, setTopic] = useState(initial?.topic ?? '');
  const [text, setText] = useState(initial?.text ?? '');
  const [allowDispatch, setAllowDispatch] = useState(Boolean(initial?.allowDispatch));
  const saving = useAction();
  const dispatchId = useId();
  const suggestedTopics = useDeclaredTopics();

  const trimmedTopic = topic.trim();
  const duplicateTopic = trimmedTopic !== '' && trimmedTopic !== initial?.topic && existingTopics.includes(trimmedTopic);
  const topicProblem = !trimmedTopic
    ? '写一个要监听的 topic，或从下面选一个。'
    : !isValidEventTopic(trimmedTopic)
      ? `topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`
      : duplicateTopic
        ? `这个智能体已经在监听 topic「${trimmedTopic}」了，同一个 topic 只能有一条监听。`
        : '';
  const trimmedText = text.trim();
  const emptyText = !trimmedText;
  const tooLong = Array.from(trimmedText).length > 2000;
  const valid = Boolean(place.workspace) && !topicProblem && !emptyText && !tooLong;

  function submit() {
    if (!valid) return;
    const built: AgentListener = {
      id: initial?.id ?? `l-${randomUuid().slice(0, 8)}`,
      topic: trimmedTopic,
      workspace: place.workspace,
      ...(place.currentProject && { project: place.currentProject }),
      text: trimmedText,
      ...(allowDispatch && { allowDispatch: true }),
      ...(initial?.paused && { paused: true }),
    };
    void saving.run(() => onSubmit(built));
  }

  return <Dialog
    title={`${initial ? '修改事件监听' : '新增事件监听'} · ${agent.name}`}
    onClose={onClose}
    onSubmit={submit}
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="primary" type="submit" busy={saving.busy} disabled={!valid || saving.busy}>保存</Button>
    </>}
  >
    <div className="timer-form pf-inline-scope">
      {onDuty && <p className="agents-timer-note">长期值守已开：收到事件会逐条发给这个工作空间里正在值守的会话，不分项目，不另开新的。</p>}
      <Field label="监听的 topic" error={topic ? topicProblem || undefined : undefined}>
        <input
          className="pf-inline-input"
          aria-label="监听的 topic"
          autoComplete="off"
          maxLength={EVENT_TOPIC_MAX_LENGTH}
          placeholder="如 github.review，可直接点下面或手填"
          value={topic}
          onChange={event => setTopic(event.target.value)}
        />
        {suggestedTopics.length > 0 && <div className="agents-topic-picks" role="group" aria-label="可选 topic">
          {suggestedTopics.map(item => <button key={item} type="button" className="agents-topic-pick"
            aria-pressed={trimmedTopic === item} onClick={() => setTopic(item)}><code>{item}</code></button>)}
        </div>}
      </Field>
      <AgentPlaceFields
        onDuty={onDuty}
        workspace={place.workspace}
        currentProject={place.currentProject}
        enabled={place.enabled}
        selectedProjects={place.selectedProjects}
        missing={place.missing}
        onWorkspace={path => { place.selectWorkspace(path); }}
        onProject={place.selectProject}
      />
      <div className="desktop-field">
        <span className="desktop-field-label">收到后做什么</span>
        <textarea className="pf-inline-input" rows={3} maxLength={2000} aria-label="收到后做什么"
          placeholder="比如：收到 PR 评审请求后查看改动并给出评审意见"
          value={text} onChange={event => setText(event.target.value)} />
        {emptyText && <p className="desktop-field-error">写明收到事件后要它做什么。</p>}
        {tooLong && <p className="desktop-field-error">最多 2000 个字。</p>}
      </div>
      {!isReadOnly && <p className="agents-timer-note" data-tone="amber" role="status">
        它收到事件后可以自己改文件、跑命令；下面的开关只管它能不能派发给别的智能体和工作流。
      </p>}
      <label className="agents-listener-dispatch" htmlFor={dispatchId}>
        <input id={dispatchId} type="checkbox" role="switch" checked={allowDispatch}
          onChange={event => setAllowDispatch(event.target.checked)} />
        <span>
          <strong>允许直接派发</strong>
          <small>关闭时，事件触发的轮次不能开工作流、提交或认领工单、发事件，派出智能体也不带授权。</small>
        </span>
      </label>
      {saving.error && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    </div>
  </Dialog>;
}
