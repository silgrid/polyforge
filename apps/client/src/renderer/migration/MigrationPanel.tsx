// The 「数据迁移」 page of one workspace on this host (its 「⋯ → 导入」, or 添加工作空间's 「从旧环境导入数据」): three steps,
// no transfer of its own. ① a prompt for the old environment's AI with the export skill's address, sha256 and the
// contract, ② where on this host the package goes, ③ 「导入」, which opens the import conversation.
import { useEffect, useState } from 'react';
import { dropPaths, exportPrompt, MIGRATION_COPY as copy } from '../../shared/migration-copy.ts';
import { copyText } from '../clipboard.ts';
import { Button, toast } from '../ui/index.ts';
import { importDropped, readKit } from './migration-api.ts';
import type { KitInfo, StartedSession } from './migration-api.ts';
import { errorText } from '../../shared/contract.ts';
import './migration.css';

export type MigrationPanelProps = {
  /** This host is the Mac's own (Kiri): its line of ② is the one that applies. */
  localStation: boolean;
  /** The workspace root on the host, and where it lives on the host's machine (a Linux install only). */
  root: string;
  hostRoot: string | null;
  /** The workspace the package goes to, and its name as shown. */
  workspace: string;
  name: string;
  /** The page is shown: it reads only then. */
  visible: boolean;
  /** Why the page cannot work now (no login). */
  blocked?: string;
  /** The import conversation the host opened. */
  onOpenSession(session: StartedSession): void;
};

type KitRead = { info?: KitInfo; error?: string };

export function MigrationPanel({ localStation, root, hostRoot, workspace, name, visible, blocked, onOpenSession }: MigrationPanelProps) {
  const [kit, setKit] = useState<KitRead>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [note, setNote] = useState<string>();

  useEffect(() => {
    if (!visible || blocked || kit) return;
    let live = true;
    readKit().then(info => { if (live) setKit({ info }); }, (error: unknown) => { if (live) setKit({ error: copy.export.unreadable(errorText(error)) }); });
    return () => { live = false; };
  }, [visible, blocked, kit]);

  if (blocked) {
    return <main className="migration-page" aria-label={copy.title}>
      <header className="migration-head"><h1>{copy.title}</h1></header>
      <p className="migration-muted" role="status">{blocked}</p>
    </main>;
  }

  const prompt = kit?.info?.kit ? exportPrompt(kit.info.kit, kit.info.contract) : undefined;
  const paths = dropPaths({ root, hostRoot, workspace });
  const lines = [
    { key: 'mac', label: copy.drop.mac, path: paths.mac, current: localStation },
    { key: 'linux', label: copy.drop.linux, path: paths.linux, current: !localStation && hostRoot !== null },
  ];
  const copyOut = (text: string, done: string) => void copyText(text).then(() => toast(done), () => toast(copy.export.copyFailed, { tone: 'error' }));

  async function startImport() {
    setBusy(true);
    setFailure(undefined);
    setNote(undefined);
    try {
      const result = await importDropped(workspace);
      if ('error' in result.session) setFailure(result.session.error);
      else {
        setNote(copy.import.opened(result.session.title));
        onOpenSession(result.session);
      }
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <main className="migration-page" aria-label={copy.title}>
    <header className="migration-head"><h1>{copy.title}</h1></header>
    <p className="migration-muted">{copy.intro(name)}</p>

    <section className="migration-card" aria-labelledby="migration-step-export">
      <h2 id="migration-step-export">{copy.steps.export}</h2>
      <p>{copy.export.lead}</p>
      {!kit && <p className="migration-muted" role="status">{copy.export.reading}</p>}
      {kit?.error && <p className="migration-error" role="alert">{kit.error}</p>}
      {kit?.info && !kit.info.kit && <p className="migration-error" role="alert">{copy.export.missing}</p>}
      {prompt && <>
        <pre className="migration-prompt" aria-label={copy.steps.export}>{prompt}</pre>
        <Button size="small" onClick={() => copyOut(prompt, copy.export.copied)}>{copy.export.copy}</Button>
      </>}
      <p className="migration-muted">{copy.export.v03}</p>
      <p className="migration-muted">{copy.export.keep}</p>
    </section>

    <section className="migration-card" aria-labelledby="migration-step-drop">
      <h2 id="migration-step-drop">{copy.steps.drop}</h2>
      <p>{copy.drop.lead}</p>
      <ul className="migration-paths">
        {lines.map(line => <li key={line.key} data-current={line.current || undefined}>
          <span>{line.label}{line.current && <strong>{copy.drop.current}</strong>}</span>
          <code>{line.path}</code>
          <Button size="small" aria-label={`${copy.drop.copy}：${line.label}`} onClick={() => copyOut(line.path, copy.drop.copied)}>{copy.drop.copy}</Button>
        </li>)}
      </ul>
    </section>

    <section className="migration-card" aria-labelledby="migration-step-import">
      <h2 id="migration-step-import">{copy.steps.import}</h2>
      <p>{copy.import.lead}</p>
      <Button kind="primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void startImport()}>{copy.import.start}</Button>
      {busy && <p className="migration-muted" role="status">{copy.import.busy}</p>}
      {failure && <p className="migration-error" role="alert">{failure}</p>}
      {note && <p className="migration-muted" role="status">{note}</p>}
    </section>
  </main>;
}
