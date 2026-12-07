// What the 「数据迁移」 page, the Mac app and the host service share of a migration's export side: the script that puts
// the export kit into an old container or the machine itself, the package search, and the words of the export guide
// (migrate-v02/export-guide.json, the kit's 使用说明 for installing it by hand).

/** The export kit's file name, as the host serves it and the guide's steps name it. */
export const EXPORT_KIT_FILE = 'export-v02-kit.tar.gz';

/**
 * 「把导出工具装进…」 (数据迁移 ① 数据从哪里来): run in the old container as its default user (`docker exec -i <c> sh -c
 * <this>`), or on the machine itself as the SSH login user (polyforge#319: a bare-metal pf), with the export kit as a
 * plain tar on stdin. The target host runs it over its ssh (workstation/service migrations.ts); for 本机 Docker 里的旧容器
 * and this Mac itself the Mac app runs it (client src/main/migration-pump.ts).
 */
export const INSTALL_KIT_SCRIPT = `# Installs the export kit (a plain tar on stdin: export-v02/SKILL.md, export-v02/export-v02.mjs) into Pi's and
# Claude Code's skills directories as export-v02. Each copy is unpacked into a temporary directory beside its
# target, checked, then renamed over the old export-v02; a failure puts back what was there and leaves no
# temporary directory. Prints each installed directory. Exits 31 (the tar), 32 (a file missing), 33 (a directory
# not writable), 34 (a rename).
umask 022
p="\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills"
c="$HOME/.claude/skills"
n=".export-v02.new.$$"
trap 'rm -rf "$p/$n" "$c/$n"' EXIT
mkdir -p "$p" "$c" || exit 33
set -- "$p"
[ "$(cd "$p" && pwd -P)" = "$(cd "$c" && pwd -P)" ] || set -- "$p" "$c"
for d; do mkdir "$d/$n" || exit 33; done
tar -xf - -C "$p/$n" || { echo '导出工具解不开（容器里要有 tar）' >&2; exit 31; }
whole() { [ -s "$1/$n/export-v02/SKILL.md" ] && [ -s "$1/$n/export-v02/export-v02.mjs" ]; }
whole "$p" || { echo '导出工具不完整' >&2; exit 32; }
if [ $# -gt 1 ]; then cp -R "$p/$n/export-v02" "$c/$n/" && whole "$c" || exit 33; fi
had() { [ -e "$1" ] || [ -L "$1" ]; }
swap() {
  if had "$1/export-v02"; then mv "$1/export-v02" "$1/$n/old" || return 1; fi
  mv "$1/$n/export-v02" "$1/export-v02" && return 0
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
  return 1
}
undo() {
  mv "$1/export-v02" "$1/$n/export-v02" || return 1
  if had "$1/$n/old"; then mv "$1/$n/old" "$1/export-v02"; fi
}
swap "$p" || exit 34
if [ $# -gt 1 ]; then swap "$c" || { undo "$p"; exit 34; }; fi
for d; do printf '%s\\n' "$d/export-v02"; done
`;

/**
 * The package search (数据迁移 ①), after `find <roots>`: export packages up to ten levels down — a bare-metal pf's
 * workspace can sit at /root/<a>/<b>/<name>, its package in scratch/raw/<batch>/ seven levels down (polyforge#319) —
 * past dependency trees, git internals and caches. POSIX find, one sh word list (the parentheses escaped for sh).
 */
export const PACKAGE_FIND = String.raw`-maxdepth 10 \( -name node_modules -o -name .git -o -name .cache \) -prune -o -type f -name 'pf-v02-export-*.tar.gz' -print`;

/** One step of the export guide: what to do, the text to paste or type, a remark. */
export type ExportGuideStep = { text: string; code?: string; hint?: string };
export type ExportGuideEnvironment = { id: string; label: string; steps: ExportGuideStep[]; notes: string[] };
/**
 * migrate-v02/export-guide.json: how to install the export kit by hand in each kind of old environment and export a
 * package, the fallback when 数据迁移 cannot put it there itself. The host renders it as the kit's 使用说明.txt.
 * `sha256`: its own words for the checksum while none is known.
 */
export type ExportGuide = { format: string; title: string; intro: string; sha256: string; environments: ExportGuideEnvironment[] };

/** A guide's words with the kit's file name and sha256 filled in; without a known sha256, the guide's own words for it. */
export function fillExportGuide(text: string, guide: Pick<ExportGuide, 'sha256'>, kit?: { file?: string; sha256?: string } | null): string {
  return text.replaceAll('{file}', kit?.file || EXPORT_KIT_FILE).replaceAll('{sha256}', kit?.sha256 || guide.sha256);
}

/** What a package's manifest says, shown beside it in the package list: where and when it was exported, its size. */
export type ManifestSummary = { exportId?: string; createdAt?: string; environment?: string; workspace?: string; entries?: number; bytes?: number; test?: string };

/** The label a test run gives the packages it makes (export-v02.mjs --test-mark): the page lists those apart. */
export const TEST_MARK = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * A parsed manifest.json's summary, the same for the host's search and the Mac app's: both package formats import
 * (import-v02.mjs FORMATS: v1 from the released export kits, v2 from the current one); any other document is no package.
 */
export function manifestSummary(manifest: unknown): ManifestSummary | undefined {
  const fieldsOf = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const doc = fieldsOf(manifest);
  if (doc?.format !== 'pf-v02-export/1' && doc?.format !== 'pf-v02-export/2') return undefined;
  const source = fieldsOf(doc.source);
  const totals = fieldsOf(doc.totals);
  const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 4096) : undefined;
  const number = (value: unknown) => Number.isSafeInteger(value) ? value as number : undefined;
  const fields: ManifestSummary = { exportId: text(doc.exportId), createdAt: text(doc.createdAt), environment: text(source?.environment),
    workspace: text(source?.workspace), entries: number(totals?.entries), bytes: number(totals?.bytes),
    ...(typeof doc.test === 'string' && TEST_MARK.test(doc.test) && { test: doc.test }) };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
