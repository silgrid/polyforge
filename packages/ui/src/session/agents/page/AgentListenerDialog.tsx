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
import { directoryLabel, projectsIn, removedWorkspaceLabel } from '../../model/session-groups.ts';

function defaultProject(workspace: Workspace | undefined, onDuty: boolean) {
  return onDuty || !workspace ? undefined : projectsIn(workspace)[0]?.key;
}

function workspaceOptionLabel(workspace: Workspace) {
  const list = projectsIn(workspace);
  if (list.length === 1) return `${workspace.name}（${list[0]!.name}）`;
  if (list.length > 1) return `${workspace.name}（${list.length} 个项目）`;
  return `${workspace.name}（没绑项目）`;
}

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
  const enabled = workspaces.filter(item => !item.disabled);
  const initWorkspacePath = initial?.workspace ?? enabled[0]?.path ?? '';
  const initWorkspace = workspaces.find(item => item.path === initWorkspacePath);
  const initProject = onDuty ? undefined : initial?.project ?? defaultProject(initWorkspace, false);

  const [topic, setTopic] = useState(initial?.topic ?? '');
  const [workspace, setWorkspace] = useState(initWorkspacePath);
  const [project, setProject] = useState<string | undefined>(initProject);
  const [text, setText] = useState(initial?.text ?? '');
  const [allowDispatch, setAllowDispatch] = useState(Boolean(initial?.allowDispatch));
  const saving = useAction();
  const dispatchId = useId();
  const suggestedTopics = useDeclaredTopics();

  const selectedWorkspace = workspaces.find(item => item.path === workspace);
  const selectedProjects = selectedWorkspace ? projectsIn(selectedWorkspace) : [];

  function resolveProject() {
    if (onDuty) return undefined;
    if (selectedProjects.length === 1) return selectedProjects[0]!.key;
    if (selectedProjects.length > 1) {
      return selectedProjects.some(item => item.key === project) ? project : selectedProjects[0]!.key;
    }
    return selectedWorkspace ? undefined : initial?.project;
  }

  function missingOption() {
    if (!initial || enabled.some(item => item.path === initial.workspace)) return undefined;
    const label = selectedWorkspace
      ? `${selectedWorkspace.name}（已停用）`
      : `${directoryLabel(initial.workspace)}（${removedWorkspaceLabel}）`;
    return { path: initial.workspace, label };
  }

  const currentProject = resolveProject();
  const missing = missingOption();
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
  const valid = Boolean(workspace) && !topicProblem && !emptyText && !tooLong;

  function changeWorkspace(nextPath: string) {
    const nextWs = workspaces.find(item => item.path === nextPath);
    setWorkspace(nextPath);
    setProject(defaultProject(nextWs, onDuty));
  }

  function submit() {
    if (!valid) return;
    const built: AgentListener = {
      id: initial?.id ?? `l-${randomUuid().slice(0, 8)}`,
      topic: trimmedTopic,
      workspace,
      ...(currentProject && { project: currentProject }),
      text: trimmedText,
      ...(allowDispatch && { allowDispatch: true }),
      ...(initial?.paused && { paused: true }),
    };
    void saving.run(() => onSubmit(built));
  }

  const title = `${initial ? '修改事件监听' : '新增事件监听'} · ${agent.name}`;
  return <Dialog
    title={title}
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
          {suggestedTopics.map(item => <button
            key={item}
            type="button"
            className="agents-topic-pick"
            aria-pressed={trimmedTopic === item}
            onClick={() => setTopic(item)}
          >
            <code>{item}</code>
          </button>)}
        </div>}
      </Field>
      {enabled.length || missing ? <Field label="在哪个工作空间">
        <select
          className="pf-inline-select"
          aria-label="在哪个工作空间"
          value={workspace}
          onChange={event => changeWorkspace(event.target.value)}
        >
          {missing && <option value={missing.path}>{missing.label}</option>}
          {enabled.map(item => <option key={item.path} value={item.path}>{workspaceOptionLabel(item)}</option>)}
        </select>
      </Field> : <Field label="在哪个工作空间" hint="还没有可用的工作空间，请先在「设置 › 工作空间」里登记。">{null}</Field>}
      {!onDuty && selectedProjects.length > 1 && <Field label="在哪个项目">
        <select
          className="pf-inline-select"
          aria-label="在哪个项目"
          value={currentProject ?? ''}
          onChange={event => setProject(event.target.value)}
        >
          {selectedProjects.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}
        </select>
      </Field>}
      <div className="desktop-field">
        <span className="desktop-field-label">收到后做什么</span>
        <textarea
          className="pf-inline-input"
          rows={3}
          maxLength={2000}
          aria-label="收到后做什么"
          placeholder="比如：收到 PR 评审请求后查看改动并给出评审意见"
          value={text}
          onChange={event => setText(event.target.value)}
        />
        {emptyText && <p className="desktop-field-error">写明收到事件后要它做什么。</p>}
        {tooLong && <p className="desktop-field-error">最多 2000 个字。</p>}
      </div>
      {!isReadOnly && <p className="agents-timer-note" data-tone="amber" role="status">
        它收到事件后可以自己改文件、跑命令；下面的开关只管它能不能派发给别的智能体和工作流。
      </p>}
      <label className="agents-listener-dispatch" htmlFor={dispatchId}>
        <input
          id={dispatchId}
          type="checkbox"
          role="switch"
          checked={allowDispatch}
          onChange={event => setAllowDispatch(event.target.checked)}
        />
        <span>
          <strong>允许直接派发</strong>
          <small>关闭时，事件触发的轮次不能开工作流、提交或认领工单、发事件，派出智能体也不带授权。</small>
        </span>
      </label>
      {saving.error && <ErrorDetail className="desktop-form-error">{saving.error}</ErrorDetail>}
    </div>
  </Dialog>;
}
