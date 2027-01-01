import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');
const wordsPath = '.polyforge/ui-words.tsv';
const exemptPath = '.polyforge/ui-words-exempt.tsv';
const deferredReason = '第二批改完就删';
const placeholder = '\u00a4';
const sentencePunct = /[。？！；，\n]/;
const hasCjk = /[\u4e00-\u9fff]/;

function configLines(path) {
  return readFileSync(path, 'utf8').split('\n').filter(line => line && !line.startsWith('#'));
}

function loadWords() {
  if (!existsSync(wordsPath)) throw new Error(`missing ${wordsPath}`);
  const exact = new Map();
  const prefixes = [];
  for (const line of configLines(wordsPath)) {
    const parts = line.split('\t');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw new Error(`invalid word row in ${wordsPath}: ${line}`);
    }
    const bad = parts[0].trim();
    const good = parts[1].trim();
    if (bad.endsWith('…')) {
      prefixes.push({ prefix: bad.slice(0, -1), bad, good });
    } else {
      exact.set(bad, good);
    }
  }
  return { exact, prefixes };
}

function loadExempt(includeDeferred) {
  if (!existsSync(exemptPath)) return [];
  const entries = [];
  for (const line of configLines(exemptPath)) {
    const parts = line.split('\t');
    if (parts.length !== 2 && parts.length !== 3) {
      throw new Error(`exempt row in ${exemptPath} must include path and reason: ${line}`);
    }
    const target = parts[0].trim();
    const word = parts.length === 3 ? parts[1].trim() : null;
    const reason = parts[parts.length - 1].trim();
    if (!target || !reason || (parts.length === 3 && !word)) {
      throw new Error(`exempt row in ${exemptPath} must include path and reason: ${line}`);
    }
    if (includeDeferred && reason === deferredReason) continue;
    entries.push({ target, word, reason });
  }
  return entries;
}

function matchesTarget(file, target) {
  return target.endsWith('/') ? file.startsWith(target) : file === target;
}

function isExempt(file, exempt) {
  return exempt.some(({ target, word }) => word === null && matchesTarget(file, target));
}

function exemptWordsFor(file, exempt) {
  const words = new Set();
  for (const { target, word } of exempt) {
    if (word !== null && matchesTarget(file, target)) words.add(word);
  }
  return words;
}

function inScope(file) {
  if (!file.startsWith('packages/ui/src/') && !file.startsWith('apps/desktop/src/renderer/')) return false;
  if (!/\.[jt]sx?$/.test(file)) return false;
  return !/\.(?:test|spec)\./.test(file);
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 16 << 20 });
  return out.split('\0').filter(Boolean);
}

function stripOuterPlaceholders(text) {
  return text.replace(/^(?:\u00a4\s+)+/, '').replace(/(?:\s+\u00a4)+$/, '').trim();
}

function candidateLabels(segment) {
  const out = new Set();
  const base = segment.trim();
  if (!base) return out;
  out.add(base);
  const stripped = stripOuterPlaceholders(base);
  if (stripped) out.add(stripped);
  const withoutParens = stripped.replace(/（[^）]*）$/, '').trim();
  if (withoutParens) out.add(withoutParens);
  return out;
}

function matchShortLabel(raw, rules) {
  const trimmed = raw.trim().replace(/。$/, '').trim();
  if (!trimmed || !hasCjk.test(trimmed) || sentencePunct.test(trimmed)) return [];
  const hits = [];
  const seen = new Set();
  const add = (bad, good) => {
    if (seen.has(bad)) return;
    seen.add(bad);
    hits.push({ bad, good });
  };
  const segments = [trimmed, ...trimmed.split(/\s*[·|／/]\s*/)];
  for (const segment of segments) {
    for (const candidate of candidateLabels(segment)) {
      const good = rules.exact.get(candidate);
      if (good) add(candidate, good);
      if (candidate.length <= 14) {
        for (const rule of rules.prefixes) {
          if (candidate.startsWith(rule.prefix) && candidate.length > rule.prefix.length) {
            add(rule.bad, rule.good);
          }
        }
      }
    }
  }
  return hits;
}

function templateText(node) {
  let combined = node.head.text;
  for (const span of node.templateSpans) {
    combined += placeholder + span.literal.text;
  }
  return combined;
}

function scanFile(file, rules, exemptWords) {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const issues = [];

  function report(node, label) {
    const hits = matchShortLabel(label, rules).filter(({ bad }) => !exemptWords.has(bad));
    if (!hits.length) return;
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    const display = label.trim().replaceAll(placeholder, '${...}');
    for (const { bad, good } of hits) {
      issues.push(`${file}:${line + 1}\t${bad}\t${good}\t${display}`);
    }
  }

  function visitJsxChildren(children) {
    let textNode = null;
    let runText = '';
    const flush = () => {
      if (textNode) report(textNode, runText);
      textNode = null;
      runText = '';
    };
    for (const child of children) {
      if (ts.isJsxText(child)) {
        const normalized = child.text.replace(/\s*\n\s*/g, ' ');
        if (!normalized.trim()) {
          if (runText && !/\s$/.test(runText)) runText += ' ';
          continue;
        }
        if (!textNode) textNode = child;
        runText += normalized;
      } else if (ts.isJsxExpression(child)) {
        if (child.expression) {
          runText += placeholder;
          visit(child.expression);
        }
      } else {
        flush();
        visit(child);
      }
    }
    flush();
  }

  function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      report(node, node.text);
      return;
    }
    if (ts.isJsxElement(node)) {
      visit(node.openingElement);
      visitJsxChildren(node.children);
      return;
    }
    if (ts.isJsxFragment(node)) {
      visitJsxChildren(node.children);
      return;
    }
    if (ts.isJsxText(node)) {
      report(node, node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      report(node, templateText(node));
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return issues;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const listOnly = args.has('--list');
  const includeDeferred = args.has('--include-deferred');
  for (const arg of args) {
    if (arg !== '--list' && arg !== '--include-deferred') {
      throw new Error('usage: wordlint.mjs [--list] [--include-deferred]');
    }
  }
  const rules = loadWords();
  const exempt = loadExempt(includeDeferred);
  const files = trackedFiles().filter(file => inScope(file) && existsSync(file) && !isExempt(file, exempt));
  const issues = [];
  for (const file of files) {
    issues.push(...scanFile(file, rules, exemptWordsFor(file, exempt)));
  }
  issues.sort();
  if (listOnly) {
    if (issues.length) process.stdout.write(`${issues.join('\n')}\n`);
    return;
  }
  if (issues.length) {
    process.stderr.write(`${issues.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    console.log(`wordlint: ${files.length} files, 0 issues`);
  }
}

main();
