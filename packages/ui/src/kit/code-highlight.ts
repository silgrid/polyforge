// Syntax highlighting shared by the file viewer and session code blocks.
// refractor (Prism grammars, MIT) is loaded on first use: the core and each grammar are separate chunks,
// so a page that never shows code never downloads them. Output is hast turned into React elements;
// nothing goes through innerHTML. Token colours live in code-highlight.css (theme variables).
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import type { Root } from 'hast';
import type { Refractor, Syntax } from 'refractor/core';

export type CodeLanguage =
  | 'bash' | 'css' | 'diff' | 'go' | 'javascript' | 'json' | 'jsx' | 'markdown'
  | 'markup' | 'python' | 'rust' | 'sql' | 'toml' | 'tsx' | 'typescript' | 'yaml';

// Beyond these the highlighter is skipped and callers show plain text (pi-web uses the same line limit).
export const highlightLimits = { maxChars: 100_000, maxLines: 1_000 } as const;

const grammars: Record<CodeLanguage, () => Promise<{ default: Syntax }>> = {
  bash: () => import('refractor/bash'),
  css: () => import('refractor/css'),
  diff: () => import('refractor/diff'),
  go: () => import('refractor/go'),
  javascript: () => import('refractor/javascript'),
  json: () => import('refractor/json'),
  jsx: () => import('refractor/jsx'),
  markdown: () => import('refractor/markdown'),
  markup: () => import('refractor/markup'),
  python: () => import('refractor/python'),
  rust: () => import('refractor/rust'),
  sql: () => import('refractor/sql'),
  toml: () => import('refractor/toml'),
  tsx: () => import('refractor/tsx'),
  typescript: () => import('refractor/typescript'),
  yaml: () => import('refractor/yaml'),
};

const aliases: Record<string, CodeLanguage> = {
  bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', shellsession: 'bash',
  css: 'css',
  diff: 'diff', patch: 'diff',
  go: 'go', golang: 'go',
  javascript: 'javascript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json', ndjson: 'json',
  jsx: 'jsx',
  markdown: 'markdown', md: 'markdown',
  markup: 'markup', html: 'markup', xml: 'markup', svg: 'markup', xhtml: 'markup', htm: 'markup',
  python: 'python', py: 'python', python3: 'python',
  rust: 'rust', rs: 'rust',
  sql: 'sql',
  toml: 'toml',
  tsx: 'tsx',
  typescript: 'typescript', ts: 'typescript', mts: 'typescript', cts: 'typescript',
  yaml: 'yaml', yml: 'yaml',
};

// File extensions that are no fence alias (dot files such as .bashrc count their name as the extension).
const extensions: Record<string, CodeLanguage> = { bashrc: 'bash', zshrc: 'bash', profile: 'bash' };

/** Maps a fence info string or alias (`ts`, `sh`, `yml`, `html`, `language-tsx` …) to a supported grammar. */
export function codeLanguage(name: string | null | undefined): CodeLanguage | undefined {
  const key = name?.trim().toLowerCase().replace(/^language-/, '').split(/[\s{,]/)[0];
  return key ? aliases[key] : undefined;
}

/** The grammar for a file path by its extension; undefined for plain text. */
export function codeLanguageForPath(path: string): CodeLanguage | undefined {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot < 0) return undefined;
  const extension = name.slice(dot + 1);
  return extensions[extension] ?? aliases[extension];
}

/** The lines of code as a file view numbers them: a last newline ends the last line and starts none. */
export function lineCount(code: string): number {
  let lines = 1;
  for (let index = code.indexOf('\n'); index >= 0 && index < code.length - 1; index = code.indexOf('\n', index + 1)) lines++;
  return lines;
}

/** Whether code is small enough to highlight (callers fall back to plain text otherwise). */
export function withinHighlightLimits(code: string): boolean {
  return code.length <= highlightLimits.maxChars && lineCount(code) <= highlightLimits.maxLines;
}

let core: Promise<Refractor> | undefined;
const loading = new Map<CodeLanguage, Promise<void>>();
// The grammars registered so far: these highlight synchronously (useLiveHighlight).
const loaded = new Map<CodeLanguage, Refractor>();

function loadGrammar(language: CodeLanguage): Promise<Refractor> {
  core ??= import('refractor/core').then((module) => module.refractor);
  return core.then((refractor) => {
    let pending = loading.get(language);
    if (!pending) {
      pending = grammars[language]().then((module) => {
        refractor.register(module.default);
        loaded.set(language, refractor);
      });
      // A failed chunk load (offline, stale deploy) may succeed on the next attempt.
      pending.catch(() => loading.delete(language));
      loading.set(language, pending);
    }
    return pending.then(() => refractor);
  });
}

/**
 * Highlights code into a hast tree of `<span class="token …">` nodes.
 * Resolves undefined when the language is unknown or the code exceeds highlightLimits.
 */
export async function highlightCode(code: string, language: string | null | undefined): Promise<Root | undefined> {
  const grammar = codeLanguage(language);
  if (!grammar || !withinHighlightLimits(code)) return undefined;
  const refractor = await loadGrammar(grammar);
  return refractor.highlight(code, grammar);
}

/** Converts a highlighted tree into React nodes (no innerHTML). */
function highlightedNodes(tree: Root): ReactNode {
  return toJsxRuntime(tree, { Fragment, jsx, jsxs });
}

/** highlightCode followed by highlightedNodes. */
export async function highlightToReact(code: string, language: string | null | undefined): Promise<ReactNode | undefined> {
  const tree = await highlightCode(code, language);
  return tree ? highlightedNodes(tree) : undefined;
}

/**
 * React hook: the highlighted nodes for code, or undefined while loading, when unsupported, too large or on a
 * load failure. Render the plain text while it is undefined, inside an element with class `code-highlight`
 * (see code-highlight.css), e.g. `<pre className="code-highlight"><code>{nodes ?? code}</code></pre>`.
 */
export function useHighlightedCode(code: string, language: string | null | undefined): ReactNode | undefined {
  const grammar = codeLanguage(language);
  const [result, setResult] = useState<{ code: string; grammar: CodeLanguage; nodes: ReactNode } | undefined>();
  useEffect(() => {
    if (!grammar || !withinHighlightLimits(code)) return;
    let current = true;
    void highlightToReact(code, grammar).then(
      (nodes) => { if (current && nodes !== undefined) setResult({ code, grammar, nodes }); },
      () => undefined,
    );
    return () => { current = false; };
  }, [code, grammar]);
  return result && result.code === code && result.grammar === grammar ? result.nodes : undefined;
}

/**
 * React hook for the file editor (FileEditor.tsx): once the grammar has loaded, code is highlighted while rendering, so
 * the highlighted layer never lags the typed text under it. Undefined until then, for an unknown language and beyond
 * highlightLimits (the editor shows the plain text).
 */
export function useLiveHighlight(code: string, language: string | null | undefined): ReactNode | undefined {
  const grammar = codeLanguage(language);
  const [, setReady] = useState(0);
  useEffect(() => {
    if (!grammar || loaded.has(grammar)) return;
    let current = true;
    void loadGrammar(grammar).then(() => { if (current) setReady((count) => count + 1); }, () => undefined);
    return () => { current = false; };
  }, [grammar]);
  const refractor = grammar && loaded.get(grammar);
  return useMemo(() => refractor && grammar && withinHighlightLimits(code)
    ? highlightedNodes(refractor.highlight(code, grammar)) : undefined, [code, grammar, refractor]);
}
