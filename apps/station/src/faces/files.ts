import type { PageBindings } from './page.ts';
import { respond } from './page.ts';
import { sessionFileDownload, sessionFileText, sessionFileEntry, type createPreview } from '../../../../packages/files/src/index.ts';

export function files(preview: ReturnType<typeof createPreview>, readRoot: (cwd: string) => string,
  writeRoot: (cwd: string) => string, filePlace: (id: string) => { cwd: string } | undefined,
  fileReadOnly: (cwd: string) => string | undefined): PageBindings {
  const download = respond(sessionFileDownload(readRoot, filePlace));
  const entry = respond(sessionFileEntry(writeRoot, filePlace, fileReadOnly));
  return {
    'GET /api/preview/ports': respond(preview.route),
    'PUT /api/sessions/{id}/file-text': respond(sessionFileText(writeRoot, filePlace, fileReadOnly)),
    'GET /api/sessions/{id}/file-download': download,
    'HEAD /api/sessions/{id}/file-download': download,
    'POST /api/sessions/{id}/file-entry': entry,
    'PATCH /api/sessions/{id}/file-entry': entry,
    'DELETE /api/sessions/{id}/file-entry': entry,
  };
}
