import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { client, errorText, pageProjectSettings, settingsProblems } from '@polyforge/contract';
import type { ProjectSettings } from '@polyforge/contract';
import { failureDetail } from './action.ts';
import { useScopedRead } from './after-outage.ts';
import { sceneRequest } from './host-login.ts';

export type ProjectSettingsRecord = { settings?: ProjectSettings; settings_rev: string; file: string; problems?: ReturnType<typeof settingsProblems> };

const settingsCall = client(sceneRequest);

function settingsRecord(value: unknown): ProjectSettingsRecord {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!row) throw new Error('主机未返回项目设置。');
  const { settings_rev, file } = row as ProjectSettingsRecord;
  if (typeof settings_rev !== 'string') throw new Error('主机未返回项目设置的版本。');
  const problems = settingsProblems(row.settings);
  return problems.unknown.length || problems.invalid !== undefined ? { problems, settings_rev, file } : { settings: problems.rest, settings_rev, file };
}

export async function readProjectSettings(profile: string, project: string, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(pageProjectSettings.read, { params: { hub: profile, project }, signal }));
}

export async function writeProjectSettings(profile: string, project: string,
  input: { settings: ProjectSettings; expected_rev: string }, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(pageProjectSettings.write, { params: { hub: profile, project }, body: input, signal }));
}

const changedElsewhere = '项目设置已被他人修改，已重新读取，请重试。';
const failed = (error: unknown) => ({ error: errorText(error), detail: failureDetail(error) || undefined });

export function useProjectSettings(profile: string, project: string, revision: number) {
  const read = useCallback((signal: AbortSignal) => readProjectSettings(profile, project, signal), [profile, project]);
  const { current, loading, refresh, wrote } = useScopedRead(JSON.stringify([profile, project]), true, read, failed);
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState<ReturnType<typeof failed>>();
  const turn = useRef(Promise.resolve());
  const newest = useRef<ProjectSettingsRecord>(undefined);
  const conflicts = useRef(0);
  useLayoutEffect(() => { newest.current = current?.data; }, [current?.data]);
  const reload = () => { setUnsaved(undefined); refresh(); };
  const seen = useRef(revision);
  useEffect(() => {
    if (seen.current === revision) return;
    seen.current = revision;
    reload();
  }, [revision]);

  const save = (change: (settings: ProjectSettings) => ProjectSettings, clearing = false) => {
    const show = (record: ProjectSettingsRecord) => { newest.current = record; wrote(() => record); };
    const asked = conflicts.current;
    const run = turn.current.then(async () => {
      if (asked !== conflicts.current) throw new Error(changedElsewhere);
      const held = newest.current;
      const settings = clearing ? held?.problems?.rest : held?.settings;
      if (!held || !settings) throw new Error(held ? '项目设置有问题，修好后再改。' : '项目设置尚未读取。');
      setSaving(true);
      try {
        show(await writeProjectSettings(profile, project, { settings: change(settings), expected_rev: held.settings_rev }));
        setUnsaved(undefined);
      } catch (failure) {
        if ((failure as { status?: number }).status === 409) {
          await readProjectSettings(profile, project).then(show, refresh);
          conflicts.current++;
          throw new Error(changedElsewhere);
        }
        setUnsaved(failed(failure));
        throw failure;
      } finally { setSaving(false); }
    });
    turn.current = run.catch(() => {});
    return run;
  };

  return { loading, saving, record: current?.data, ...unsaved ?? (loading ? undefined : current?.failure), reload, save };
}

export type ProjectSettingsState = ReturnType<typeof useProjectSettings>;

export function withoutEmpty<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined && item !== null);
  return entries.length ? Object.fromEntries(entries) as T : undefined;
}
