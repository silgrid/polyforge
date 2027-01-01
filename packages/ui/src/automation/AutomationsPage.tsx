import { useEffect, useState } from 'react';
import type { ComponentType } from 'react';
import type { Automation } from '@polyforge/contract';
import { isCustom, partitionLibrary, pickLibraryItem } from '@polyforge/ui/kit/browser';
import {
  BackIcon,
  Button,
  ConfirmActionDialog,
  EmptyState,
  ErrorDetail,
  LibraryList,
  LibraryTags,
  useConfirmAction,
  useInstalledFold,
} from '@polyforge/ui/kit/components';
import { useAutomations } from './api.ts';
import { AutomationDetail } from './AutomationDetail.tsx';
import { automationTags, filterAutomations, scheduleSummary } from './model.ts';
import './automations-page.css';

export function AutomationsPage({
  icon: Icon,
  blocked,
  connectionAction,
  asked,
  onAsked,
}: {
  icon: ComponentType<{ name: 'search' }>;
  blocked?: string;
  connectionAction?: { label: string; run: () => void };
  asked?: string;
  onAsked?: () => void;
}) {
  const { automations, loaded, error, writingIds, writeRevs, change, reload } = useAutomations(blocked === undefined);
  const [installedFolded, setInstalledFolded] = useInstalledFold('automationsInstalledFolded');
  const [selected, setSelected] = useState<string>();
  const [askedId, setAskedId] = useState<string>();
  const [query, setQuery] = useState('');
  const deleting = useConfirmAction<Automation>();

  useEffect(() => {
    if (!asked) return;
    setAskedId(asked);
    setSelected(asked);
    reload();
    onAsked?.();
  }, [asked, reload, onAsked]);

  const askedTarget = askedId ? automations.find(row => row.id === askedId) : undefined;
  const missingAsked = loaded && askedId && !askedTarget ? askedId : undefined;

  useEffect(() => {
    if (askedTarget?.origin) setInstalledFolded(false);
  }, [askedTarget?.id, Boolean(askedTarget?.origin)]);

  if (blocked !== undefined) {
    return <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
      {blocked}
    </EmptyState>;
  }

  const found = filterAutomations(automations, query);
  const groupOptions = {
    name: (row: Automation) => row.name,
    builtin: () => false,
    origin: (row: Automation) => row.origin,
  };
  const { installed: allInstalled } = partitionLibrary(automations, groupOptions);
  const { installed, custom } = partitionLibrary(found, groupOptions);
  const words = query.trim();
  const visible = [...(words.length > 0 || !installedFolded ? installed : []), ...custom];
  const automation = missingAsked
    ? undefined
    : pickLibraryItem({
      selected,
      keyOf: row => row.id,
      all: automations,
      visible,
      installed: allInstalled,
    });

  function selectRow(id: string) {
    setAskedId(undefined);
    setSelected(id);
  }

  function clearSelection() {
    setAskedId(undefined);
    setSelected(undefined);
  }

  function renderRow(row: Automation) {
    const tags = automationTags(row);
    const sub = [scheduleSummary(row.schedule), row.note].filter(Boolean).join(' · ');
    return <button
      key={row.id}
      type="button"
      className="pf-list-row"
      aria-pressed={row === automation}
      onClick={() => selectRow(row.id)}
    >
      <span className="agents-face" data-face={[...row.name][0]} data-own={isCustom(row) || undefined} aria-hidden="true" />
      <span className="agents-row-name"><strong>{row.name}</strong><LibraryTags tags={tags} /></span>
      <small>{sub}</small>
    </button>;
  }

  const missingView = missingAsked && <section className="agents-detail" aria-label="自动化详情">
    {automations.length > 0 && <div className="automation-missing-bar">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />}
        onClick={clearSelection} />
    </div>}
    <EmptyState className="automation-empty-page" title="这个任务已经删掉">
      这条提醒对应的自动化任务（<code>{missingAsked}</code>）已不存在。
    </EmptyState>
  </section>;

  return <main className="agents-page" aria-label="自动化">
    <div className="agents-content">
      <header className="agents-head">
        <h1>自动化</h1>
      </header>
      {error && <div className="agents-error">
        <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
        <Button onClick={reload}>重试</Button>
      </div>}
      {!loaded && !error && <p className="agents-empty" role="status">正在读取自动化…</p>}
      {loaded && !error && automations.length === 0 && (missingView || <EmptyState
        className="automation-empty-page"
        title="还没有自动化任务"
      >
        自动化任务按计划在主机上运行 TypeScript 脚本，可单独执行，也可通过 <code>pf event send</code> 发出事件由智能体监听处理。
        在「自动化 › 新建」中和 AI 聊清楚触发条件与脚本逻辑即可创建，也可以从 AIHub 安装已公开的自动化任务。
      </EmptyState>)}
      {automations.length > 0 && <div
        className="agents-layout"
        data-detail={missingAsked || automation?.id === selected ? '' : undefined}
      >
        <LibraryList
          ariaLabel="自动化列表"
          intro={<p className="agents-note">主机按计划运行 TypeScript 脚本，可发出事件交由智能体处理。</p>}
          searchLabel="搜索自动化"
          query={query}
          onQuery={setQuery}
          searchIcon={<Icon name="search" />}
          installed={installed}
          custom={custom}
          folded={installedFolded}
          onToggleFold={() => setInstalledFolded(!installedFolded)}
          renderRow={renderRow}
          emptyCustom="暂无自定义自动化任务。可在「自动化 › 新建」中让 AI 协助编写。"
          emptySearch="没有匹配的自动化任务。"
        />
        {missingView || (automation && <AutomationDetail
          key={automation.id}
          automation={automation}
          writing={writingIds.has(automation.id)}
          writeRev={writeRevs[automation.id] ?? 0}
          change={change}
          onDelete={() => deleting.ask(automation)}
          onBack={clearSelection}
        />)}
      </div>}
    </div>
    <ConfirmActionDialog
      action={deleting}
      title={`删除「${deleting.subject?.name}」？`}
      points={[
        '正在运行的脚本会立即停下。',
        '历史版本、运行记录和此任务的本地数据目录会一并删除。',
      ]}
      confirmLabel="删除"
      onConfirm={({ id }) => change({ action: 'delete', id })}
      done={clearSelection}
    />
  </main>;
}
