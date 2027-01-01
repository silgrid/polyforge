import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../../..');
const table = 'apps/desktop/src/renderer/tokens.css';
const files = ['packages/ui/src/**/*.css', 'apps/desktop/src/**/*.css']
  .flatMap(pattern => globSync(pattern, { cwd: root })).filter(file => !file.includes('/fonts/')).sort();

interface Declaration { file: string; line: number; selector: string; property: string; value: string }
const declarations = (file: string, text: string): Declaration[] => {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  const open: string[] = [];
  return [...css.matchAll(/([^;{}]*)([;{}])/g)].flatMap(({ 1: part, 2: end, index }) => {
    const [, property, value] = /^\s*(-{0,2}[a-z][\w-]*)\s*:\s*([\s\S]+)$/.exec(part!) ?? [];
    const line = css.slice(0, index + part!.search(/\S|$/)).split('\n').length;
    const selector = open.at(-1) ?? '';
    if (end === '{') open.push(part!.trim().replace(/\s+/g, ' '));
    if (end === '}') open.pop();
    return end !== '{' && property ? [{ file, line, selector, property, value: value!.trim() }] : [];
  });
};

const prose = new Map([['packages/ui/src/kit/session-markdown.css',
  ['.session-markdown :is(h1, h2, h3, h4, h5, h6)', '.session-markdown :is(strong, b)', '.session-markdown-table th']]]);
const grey = String.raw`var\(--(line|line-soft|line-box|pf-term-line|pf-term-button-line)\b`;
const literal = String.raw`#[\da-f]{3}|\b(rgb|hsl)a?\(`;
const rules: Record<string, (found: Declaration) => boolean> = {
  'a grey line is var(--hair) wide': ({ property, value }) => /^border/.test(property)
    && (/-width$/.test(property) ? /\b1px\b/.test(value)
      : new RegExp(String.raw`\b1px solid (transparent$|${literal}|${grey}|color-mix\(in srgb, ${grey})`, 'i').test(value)),
  'the line between two buttons is lighter than their outline': ({ selector, property, value }) => /^border/.test(property)
    && /\bbutton \+ button$/.test(selector) && /var\(--line(-box)?\)/.test(value),
  'a radius is one of --r4 … --r20': ({ property, value }) => /radius$/.test(property)
    && [...value.matchAll(/(?<![\w.-])([\d.]+)px/g)].some(([, size]) => Number(size) >= 3 && !/^999?$/.test(size!)),
  'no weight is over 500 but a message’s prose': ({ file, selector, property, value }) => /^font(-weight)?$/.test(property)
    && /\bbold(er)?\b|\b(5[5-9]|[6-9]\d)\d\b/.test(value.replace(/var\(--[\w-]+/g, ''))
    && !(value === '600' && prose.get(file)?.includes(selector)),
  'a shadow blurred over 10px is a token': ({ file, property, value }) => property === 'box-shadow' && file !== table
    && new RegExp(literal, 'i').test(value) && value.split(/,(?![^(]*\))/).some(shadow => {
      const [, , blur = 0] = [...shadow.replace(/\([^)]*\)/g, '').matchAll(/(?<![\w#-])-?[\d.]+(px)?(?![\w%])/g)].map(([size]) => parseFloat(size));
      return blur > 10;
    }),
};

for (const [name, broken] of Object.entries(rules)) test(name, () => {
  assert.ok(files.length > 70, 'the stylesheets');
  const found = files.flatMap(file => declarations(file, readFileSync(resolve(root, file), 'utf8'))).filter(broken);
  assert.deepEqual(found.map(({ file, line, property, value }) => `${file}:${line} ${property}: ${value}`), []);
});

test('the rules catch the old forms and nothing else', () => {
  const catches = (css: string) => {
    const [found] = declarations('packages/ui/src/kit/session-markdown.css', css);
    return Object.keys(rules).findIndex(name => rules[name]!(found!));
  };
  assert.deepEqual(['a { border: 1px solid var(--line); }', 'a { border-top: 1px solid transparent }', 'a { border: 1px solid #e4e6ea }',
    'a { border-width: 1px 0 0 }',
    '.x button + button { border-left: var(--hair) solid var(--line) }', 'a { border-radius: 5px; }', 'a { --x-radius: 7px; }', 'a { font-weight: 650; }', 'a { font: 650 11px serif }',
    '.session-markdown em { font-weight: 600 }', 'a { box-shadow: 0 8px 28px rgb(0 0 0 / .18) }'].map(catches), [0, 0, 0, 0, 1, 2, 2, 3, 3, 3, 4]);
  assert.deepEqual(['a { border: 1px dashed var(--line) }', 'a { border: 1px solid var(--red) }', 'a { border-radius: 2px }',
    'a { border-radius: 50% }', 'a { border-radius: 999px }', '.session-markdown :is(strong, b) { font-weight: 600 }',
    'a { font: calc(12px * var(--x, 1))/1.55 serif }', 'a { box-shadow: 0 0 0 2px rgb(0 0 0 / .1) }'].map(catches), Array(8).fill(-1));
});

test('the launcher takes the page\'s tokens, writes only the two it changes, and uses none that is undefined', () => {
  const file = 'apps/desktop/src/launcher/style.css', text = readFileSync(resolve(root, file), 'utf8');
  assert.match(text, /^@import '\.\.\/renderer\/tokens\.css';$/m);
  const defined = new Set(declarations(table, readFileSync(resolve(root, table), 'utf8')).map(({ property }) => property));
  const own = declarations(file, text);
  assert.deepEqual(own.filter(({ selector }) => selector === ':root').map(({ property }) => property), ['--pf-safe-bottom', '--pf-font-mono']);
  const used = own.flatMap(({ value }) => [...value.matchAll(/var\((--[\w-]+)\)/g)].map(([, name]) => name!));
  assert.deepEqual(used.filter(name => !defined.has(name)), []);
});

test('chart palette tokens --chart-0 through --chart-4 are defined across light, dark and mist themes', () => {
  const css = readFileSync(resolve(root, table), 'utf8');
  const lightBlock = /:root\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  const darkBlock = /\[data-theme='dark'\]\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  const mistBlock = /\[data-theme='mist'\]\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  for (const token of ['--chart-0', '--chart-1', '--chart-2', '--chart-3', '--chart-4']) {
    assert.ok(lightBlock.includes(`${token}:`), `light missing ${token}`);
    assert.ok(darkBlock.includes(`${token}:`), `dark missing ${token}`);
    assert.ok(mistBlock.includes(`${token}:`), `mist missing ${token}`);
  }
  assert.ok(mistBlock.includes('--chart-1: #0b8068') || mistBlock.includes('--chart-1:#0b8068'));
});
