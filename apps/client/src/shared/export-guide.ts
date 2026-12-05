// The 「数据迁移」 page's step ① guide: what to do in each kind of old environment to export a package. Its words are
// migrate-v02/export-guide.json's, the one source the target host also renders as the export kit's 使用说明.txt
// (workstation/service import-v02-upload.ts guideText); its shape and how its words are filled in are @polyforge/shared's.
import { fillExportGuide } from '@polyforge/shared';
import type { ExportGuide } from '@polyforge/shared';
import guide from '../../../workstation/migrate-v02/export-guide.json' with { type: 'json' };

export const EXPORT_GUIDE: ExportGuide = guide;

/** A step's words with the kit's file name and sha256; while the page does not know the sha256, the guide's own words for it. */
export const fillGuide = (text: string, kit: { file?: string; sha256?: string } | null | undefined) => fillExportGuide(text, EXPORT_GUIDE, kit);
