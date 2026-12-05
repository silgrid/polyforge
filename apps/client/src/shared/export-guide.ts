// The 「数据迁移」 page's step ① guide: what to do in each kind of old environment to export a package. Its words are
// migrate-v02/export-guide.json's, the one source the target host also renders as the export kit's 使用说明.txt
// (workstation/service import-v02-upload.ts guideText). Once the shared package (SHARED) lands it may move there.
import guide from '../../../workstation/migrate-v02/export-guide.json' with { type: 'json' };

/** One step: what to do, the text to paste or type (with a copy button), a remark; `skippable` once the kit is in the container. */
export type ExportGuideStep = { text: string; code?: string; hint?: string; skippable?: boolean };
export type ExportGuideEnvironment = { id: string; label: string; steps: ExportGuideStep[]; notes: string[] };
export type ExportGuide = { format: string; title: string; intro: string; sha256: string; skippable: string; environments: ExportGuideEnvironment[] };

export const EXPORT_GUIDE: ExportGuide = guide;

/** A step's words with the kit's file name and sha256; while the page does not know the sha256, the guide's own words for it. */
export function fillGuide(text: string, kit: { file?: string; sha256?: string } | null | undefined): string {
  return text.replaceAll('{file}', kit?.file || 'export-v02-kit.tar.gz').replaceAll('{sha256}', kit?.sha256 || EXPORT_GUIDE.sha256);
}
