import { useEffect, useRef, useState } from 'react';
import { errorText, EVENT_TOPIC_MAX_LENGTH, isValidEventTopic } from '@polyforge/contract';
import type {
  Automation,
  AutomationChange,
  AutomationDraft,
  AutomationExistingChoice,
  AutomationSchedule,
  AutomationTrialEvent,
} from '@polyforge/contract';
import {
  Button,
  DraftEditor,
  ErrorDetail,
  RemoveButton,
  useAction,
} from '@polyforge/ui/kit/components';
import type { DraftEditorHost, DraftSaveOptions } from '@polyforge/ui/kit/components';
import { readAutomationVersions } from './api.ts';
import type { AutomationChangeResult } from './api.ts';
import { automationDraftStore } from './draft/index.ts';
import type { AutomationDraftView, PendingAutomationFields } from './draft/index.ts';
import { ExistingEventsDialog } from './AutomationEnableDialogs.tsx';
import { AutomationScheduleFields } from './AutomationScheduleFields.tsx';
import { AutomationTrialCard } from './AutomationTrialCard.tsx';
import { existingEventsFromError } from './model.ts';

const typingRest = 500;

export type AutomationSaved = {
  id?: string;
  overwrite?: true;
  version?: string;
  newVersion?: string;
};

export const automationDraftName = (draft: AutomationDraft, automations: readonly Automation[]) =>
  automations.find(row => row.id === draft.id)?.name || draft.name?.trim() || '未命名';

export const automationDropLabel = ({ fresh }: AutomationDraft) => fresh ? '删除草稿' : '放弃修改';

type PendingSavePrompt = {
  options?: DraftSaveOptions;
  events: AutomationTrialEvent[];
};

function TopicsField({
  topics,
  onAdd,
  onRemove,
}: {
  topics: readonly string[];
  onAdd: (topic: string) => void;
  onRemove: (topic: string) => void;
}) {
  const [topicDraft, setTopicDraft] = useState('');
  const [topicError, setTopicError] = useState<string>();

  function submit() {
    const value = topicDraft.trim();
    if (!value) return;
    if (!isValidEventTopic(value)) {
      setTopicError(`topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
      return;
    }
    setTopicError(undefined);
    setTopicDraft('');
    onAdd(value);
  }

  return <section className="automation-editor-block">
    <h2>会发的 topic</h2>
    {topics.length > 0 && <div className="automation-topic-chips">
      {topics.map(topic => <span key={topic} className="automation-topic-chip">
        <code className="automation-topic">{topic}</code>
        <RemoveButton label={`移除 topic ${topic}`} onClick={() => onRemove(topic)} />
      </span>)}
    </div>}
    <div className="automation-topic-add">
      <input
        className="pf-inline-input"
        aria-label="添加 topic"
        placeholder="比如 github.review"
        maxLength={EVENT_TOPIC_MAX_LENGTH}
        value={topicDraft}
        onChange={event => {
          setTopicError(undefined);
          setTopicDraft(event.target.value);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        }}
      />
      <Button size="small" onClick={submit}>添加</Button>
    </div>
    <small className="agents-note">声明后会出现在智能体页的监听选项里；只执行不发事件可以留空。</small>
    {topicError && <ErrorDetail className="desktop-form-error">{topicError}</ErrorDetail>}
  </section>;
}

function AutomationTextLine({
  label,
  placeholder,
  maxLength,
  value,
  onChange,
  onCommit,
  onRevert,
}: {
  label: string;
  placeholder: string;
  maxLength: number;
  value: string;
  onChange: (next: string) => void;
  onCommit: () => void;
  onRevert: () => void;
}) {
  return <input
    className="pf-inline-input"
    aria-label={label}
    spellCheck={false}
    autoComplete="off"
    placeholder={placeholder}
    maxLength={maxLength}
    value={value}
    onChange={event => onChange(event.target.value)}
    onBlur={onCommit}
    onKeyDown={({ key, keyCode, nativeEvent }) => {
      if (nativeEvent.isComposing || keyCode === 229) return;
      if (key === 'Enter') onCommit();
      if (key === 'Escape') onRevert();
    }}
  />;
}

function AutomationMetaFields({
  id,
  fresh,
  current,
  onEdit,
  onCommit,
}: {
  id: string;
  fresh?: boolean;
  current: AutomationDraftView;
  onEdit: (patch: (view: AutomationDraftView) => PendingAutomationFields) => void;
  onCommit: () => void;
}) {
  const line = (key: 'name' | 'slug' | 'note', label: string, placeholder: string, maxLength: number) => (
    <AutomationTextLine
      label={label}
      placeholder={placeholder}
      maxLength={maxLength}
      value={current[key]}
      onChange={next => onEdit(() => ({ [key]: next }))}
      onCommit={onCommit}
      onRevert={() => automationDraftStore.revertField(id, key)}
    />
  );

  return <>
    <section>
      <h2>名称</h2>
      {line('name', '名称', '比如：检查待审 PR', 60)}
    </section>
    {fresh ? <section>
      <h2>调用名</h2>
      {line('slug', '调用名', '小写字母、数字、连字符，比如 pr-review-watch', 64)}
      <small className="agents-note">存了以后不能改；脚本目录和 AIHub 公开都按它识别。</small>
    </section> : <section className="agents-fixed-name">
      <h2>调用名</h2>
      <p><code>{id}</code></p>
      <small>保存以后不能改。</small>
    </section>}
    <section>
      <h2>说明</h2>
      {line('note', '说明', '一句话写清这个任务做什么', 200)}
    </section>
  </>;
}

export function AutomationEditor({
  automation,
  draft,
  change,
  reload,
  latestDraft,
  onSaved,
  onDrop,
  onRestart,
  onBack,
  ...session
}: DraftEditorHost & {
  automation?: Automation;
  draft: AutomationDraft;
  change: (input: AutomationChange) => Promise<AutomationChangeResult>;
  reload: () => void;
  latestDraft: () => AutomationDraft | undefined;
  onSaved: (saved: AutomationSaved) => void;
  onDrop: () => void;
  onRestart: (writesDone: () => Promise<void>) => void;
  onBack: () => void;
}) {
  const { id, fresh, problem } = draft;
  const titleName = automation?.name ?? (draft.name?.trim() || '未命名');
  const { current, unsaved, error: writeError, timeoutError } = automationDraftStore.useDraftState(draft);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [savePrompt, setSavePrompt] = useState<PendingSavePrompt>();
  const [savePromptError, setSavePromptError] = useState<string>();
  const promptAction = useAction();
  const trialAction = useAction();
  const restTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const changeRef = useRef(change);
  changeRef.current = change;

  const flush = () => {
    clearTimeout(restTimer.current);
    return automationDraftStore.flush(id, input => changeRef.current(input));
  };
  const writesDone = () => automationDraftStore.writesDone(id);
  useEffect(() => () => { void flush(); }, [id]);

  function editField(patch: (view: AutomationDraftView) => PendingAutomationFields, immediate = false) {
    automationDraftStore.update(draft, patch);
    clearTimeout(restTimer.current);
    if (immediate) void flush();
    else restTimer.current = setTimeout(() => void flush(), typingRest);
  }

  async function save(options?: DraftSaveOptions) {
    try {
      const saved = await change({ action: 'draft-save', id, ...options });
      automationDraftStore.clear(id);
      onSaved({ id: saved.saved, overwrite: options?.overwrite, version: saved.version, newVersion: saved.newVersion });
    } catch (caught) {
      const pending = existingEventsFromError(caught);
      if (pending) {
        setSavePromptError(undefined);
        setSavePrompt({ options, events: pending });
        return;
      }
      throw caught;
    }
  }

  function confirmSaveWithExisting(choice: AutomationExistingChoice) {
    if (!savePrompt) return;
    setSavePromptError(undefined);
    void promptAction.run(async () => {
      try {
        const saved = await change({ action: 'draft-save', id, ...savePrompt.options, existing: choice });
        automationDraftStore.clear(id);
        setSavePrompt(undefined);
        onSaved({
          id: saved.saved,
          overwrite: savePrompt.options?.overwrite,
          version: saved.version,
          newVersion: saved.newVersion,
        });
      } catch (caught) {
        setSavePromptError(errorText(caught));
      }
    });
  }

  const startTrial = () => void trialAction.run(async () => {
    if (!await flush()) return;
    await change({ action: 'trial', id });
  }, { key: 'start' });
  const stopTrial = () => void trialAction.run(() => change({ action: 'trial-stop', id }), { key: 'stop' });

  const blockedByDraft = Boolean(writeError || timeoutError);
  const trialRunning = draft.trial?.status === 'running';
  const canTrial = !problem && !sessionBusy && !blockedByDraft && Boolean(current.script.trim());
  const ready = !problem && !blockedByDraft && Boolean(
    current.name.trim() && (!fresh || current.slug.trim()) && current.schedule && current.script.trim(),
  );
  const readVersionShared = automation?.version
    ? () => readAutomationVersions(id).then(reply =>
      Boolean(reply.versions.find(row => row.version === automation.version)?.shared?.length))
    : undefined;

  return <>
    <DraftEditor
      {...session}
      draft={draft}
      builtin={false}
      origin={automation?.origin}
      currentVersion={automation?.version}
      readVersionShared={readVersionShared}
      kind="自动化"
      title={fresh ? '新建自动化' : `编辑「${titleName}」`}
      untouchedLabel={fresh ? '还是空的' : '还没改动'}
      dropLabel={automationDropLabel(draft)}
      editing={{ unsaved, flush, writesDone }}
      ready={ready}
      reload={reload}
      latestDraft={latestDraft}
      onBusyChange={setSessionBusy}
      onSave={save}
      onDrop={onDrop}
      onRestart={onRestart}
      onBack={onBack}
      banner={writeError && <div className="agents-error">
        <ErrorDetail className="desktop-form-error">{`草稿保存失败：${writeError}`}</ErrorDetail>
        <Button size="small" onClick={() => void flush()}>重试</Button>
      </div>}
      actions={trialRunning
        ? <Button kind="danger-outline" busy={trialAction.isBusy('stop')} onClick={stopTrial}>停止试跑</Button>
        : <Button busy={trialAction.isBusy('start')} disabled={!canTrial || trialAction.busy} onClick={startTrial}>试跑</Button>}
    >
      {problem ? <ErrorDetail className="desktop-form-error">
        {`设置读不出来：${problem}。让 AI 改好，或者${automationDropLabel(draft)}。`}
      </ErrorDetail> : <>
        <AutomationMetaFields id={id} fresh={fresh} current={current} onEdit={editField} onCommit={() => void flush()} />
        <AutomationScheduleFields
          schedule={current.schedule}
          timeoutText={current.timeoutText}
          timeoutError={timeoutError}
          onUpdateSchedule={(transform: (s?: AutomationSchedule) => AutomationSchedule) =>
            editField(view => {
              const nextSchedule = transform(view.schedule);
              return {
                schedule: nextSchedule,
                ...(nextSchedule.kind === 'continuous' && { timeoutText: '' }),
              };
            }, true)}
          onTimeoutChange={next => editField(() => ({ timeoutText: next }))}
          onTimeoutCommit={() => void flush()}
        />
        <TopicsField
          topics={current.topics}
          onAdd={topic => editField(view => ({
            topics: view.topics.includes(topic) ? view.topics : [...view.topics, topic],
          }), true)}
          onRemove={topic => editField(view => ({
            topics: view.topics.filter(item => item !== topic),
          }), true)}
        />
      </>}
      <section className="automation-script-editor">
        <h2>脚本（main.ts）</h2>
        <textarea
          className="pf-inline-input automation-script-input"
          aria-label="脚本"
          spellCheck={false}
          rows={14}
          placeholder={fresh ? '在左边告诉 AI 你想让它做什么，或直接在这里写 TypeScript 脚本。' : undefined}
          value={current.script}
          onChange={event => editField(() => ({ script: event.target.value }))}
          onBlur={() => void flush()}
        />
        <small className="agents-note">脚本读不到你自己设的环境变量；gh、git 用这台主机上已登录的账号。</small>
      </section>
      <AutomationTrialCard trial={draft.trial} error={trialAction.error} />
    </DraftEditor>
    {savePrompt && <ExistingEventsDialog
      name={titleName}
      mode="save"
      events={savePrompt.events}
      busy={promptAction.busy}
      error={savePromptError}
      onConfirm={confirmSaveWithExisting}
      onClose={() => { if (!promptAction.busy) setSavePrompt(undefined); }}
    />}
  </>;
}
