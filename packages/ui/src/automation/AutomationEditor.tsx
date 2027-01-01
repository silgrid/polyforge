import { useState } from 'react';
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
  useDraftEditing,
  useDraftWrites,
} from '@polyforge/ui/kit/components';
import type { DraftEditorHost, DraftSaveOptions } from '@polyforge/ui/kit/components';
import { automationTexts, readAutomationVersions } from './api.ts';
import type { AutomationChangeResult, AutomationDraftField } from './api.ts';
import { ExistingEventsDialog } from './AutomationEnableDialogs.tsx';
import { AutomationScheduleFields } from './AutomationScheduleFields.tsx';
import { AutomationTrialCard } from './AutomationTrialCard.tsx';
import { existingEventsFromError } from './model.ts';

export type AutomationSaved = {
  id?: string;
  overwrite?: true;
  version?: string;
  newVersion?: string;
};

export const automationDraftName = (draft: AutomationDraft, automations: readonly Automation[]) =>
  automations.find(row => row.id === draft.id)?.name || draft.name?.trim() || '未命名';

export const automationDropLabel = ({ fresh }: AutomationDraft) => fresh ? '丢弃' : '放弃修改';

type PendingSavePrompt = {
  options?: DraftSaveOptions;
  events: AutomationTrialEvent[];
};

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
  const writes = useDraftWrites(titleName);
  const writeText = (field: AutomationDraftField, value: string) =>
    writes.send(() => change({ action: 'draft-change', id, [field]: value }));
  const editing = useDraftEditing({ draft, texts: automationTexts, writes, writeText });
  const { textOf, flush, input, longText } = editing;

  const [sessionBusy, setSessionBusy] = useState(false);
  const [topicDraft, setTopicDraft] = useState('');
  const [topicError, setTopicError] = useState<string>();
  const [savePrompt, setSavePrompt] = useState<PendingSavePrompt>();
  const [savePromptError, setSavePromptError] = useState<string>();
  const promptAction = useAction();
  const trialAction = useAction();

  const trial = draft.trial;
  const trialRunning = trial?.status === 'running';

  function writeSchedule(schedule: AutomationSchedule) {
    void writes.send(() => change({ action: 'draft-change', id, schedule }));
  }

  function writeTimeout(timeoutMinutes: number | null) {
    void writes.send(() => change({ action: 'draft-change', id, timeoutMinutes }));
  }

  function addTopic() {
    const value = topicDraft.trim();
    if (!value) return;
    if (!isValidEventTopic(value)) {
      setTopicError(`topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
      return;
    }
    setTopicError(undefined);
    setTopicDraft('');
    if (draft.topics.includes(value)) return;
    void writes.send(() => change({ action: 'draft-change', id, topics: [...draft.topics, value] }));
  }

  function removeTopic(target: string) {
    const next = draft.topics.filter(item => item !== target);
    void writes.send(() => change({ action: 'draft-change', id, topics: next }));
  }

  async function save(options?: DraftSaveOptions) {
    try {
      const saved = await change({ action: 'draft-save', id, ...options });
      onSaved({
        id: saved.saved,
        overwrite: options?.overwrite,
        version: saved.version,
        newVersion: saved.newVersion,
      });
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

  function startTrial() {
    void trialAction.run(async () => {
      if (!await flush()) return;
      await change({ action: 'trial', id });
    }, { key: 'start' });
  }

  function stopTrial() {
    void trialAction.run(async () => {
      await change({ action: 'trial-stop', id });
    }, { key: 'stop' });
  }

  const canTrial = !problem && !sessionBusy && Boolean(textOf('script').trim());
  const ready = !problem && Boolean(
    textOf('name').trim()
    && (!fresh || textOf('slug').trim())
    && draft.schedule
    && textOf('script').trim(),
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
      editing={editing}
      ready={ready}
      reload={reload}
      latestDraft={latestDraft}
      onBusyChange={setSessionBusy}
      onSave={save}
      onDrop={onDrop}
      onRestart={onRestart}
      onBack={onBack}
      actions={trialRunning
        ? <Button kind="danger-outline" busy={trialAction.isBusy('stop')} onClick={stopTrial}>停止试跑</Button>
        : <Button busy={trialAction.isBusy('start')} disabled={!canTrial || trialAction.busy} onClick={startTrial}>试跑</Button>}
    >
      {problem ? <ErrorDetail className="desktop-form-error">
        {`设置读不出来：${problem}。让 AI 改好，或者放弃这份草稿。`}
      </ErrorDetail> : <>
        <section>
          <h2>名称</h2>
          {input('name', '名称', { placeholder: '比如：检查待审 PR', maxLength: 60 })}
        </section>
        {fresh ? <section>
          <h2>调用名</h2>
          {input('slug', '调用名', { placeholder: '小写字母、数字、连字符，比如 pr-review-watch', maxLength: 64 })}
          <small className="agents-note">存了以后不能改；脚本目录和 AIHub 公开都按它识别。</small>
        </section> : <section className="agents-fixed-name">
          <h2>调用名</h2>
          <p><code>{id}</code></p>
          <small>保存以后不能改。</small>
        </section>}
        <section>
          <h2>说明</h2>
          {input('note', '说明', { placeholder: '一句话写清这个任务做什么', maxLength: 200 })}
        </section>
        <AutomationScheduleFields
          schedule={draft.schedule}
          timeoutMinutes={draft.timeoutMinutes}
          onSchedule={writeSchedule}
          onTimeout={writeTimeout}
        />
        <section className="automation-editor-block">
          <h2>会发的 topic</h2>
          {draft.topics.length > 0 && <div className="automation-topic-chips">
            {draft.topics.map(topic => <span key={topic} className="automation-topic-chip">
              <code className="automation-topic">{topic}</code>
              <RemoveButton label={`移除 topic ${topic}`} onClick={() => removeTopic(topic)} />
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
                  addTopic();
                }
              }}
            />
            <Button size="small" onClick={addTopic}>添加</Button>
          </div>
          <small className="agents-note">声明后会出现在智能体页的监听选项里；只执行不发事件可以留空。</small>
          {topicError && <ErrorDetail className="desktop-form-error">{topicError}</ErrorDetail>}
        </section>
      </>}
      <section className="automation-script-editor">
        <h2>脚本（main.ts）</h2>
        {longText('script', '脚本', fresh ? '在左边告诉 AI 你想让它做什么，或直接在这里写 TypeScript 脚本。' : undefined, {
          className: 'pf-inline-input automation-script-input',
          rows: 14,
        })}
        <small className="agents-note">
          脚本只带主机白名单环境变量，自定义环境变量不会传入；需登录的工具（如 gh、git）请使用本机已登录状态。
        </small>
      </section>
      <AutomationTrialCard
        trial={trial}
        starting={trialAction.isBusy('start')}
        stopping={trialAction.isBusy('stop')}
        canRun={canTrial}
        error={trialAction.error}
        onStart={startTrial}
        onStop={stopTrial}
      />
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
