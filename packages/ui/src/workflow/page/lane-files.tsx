import type { LaneFiles } from '@polyforge/contract';
import { SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { briefFiles } from '../model.ts';

export function LaneFileList({ files }: { files: LaneFiles }) {
  return Object.entries(briefFiles(files)).map(([path, text]) => <details key={path} className="wf-brief">
    <summary className="pf-disclosure"><code>{path}</code></summary>
    {path.endsWith('.md')
      ? <div className="wf-markdown"><SafeSessionMarkdown text={text} /></div>
      : <pre className="wf-markdown">{text}</pre>}
  </details>);
}
