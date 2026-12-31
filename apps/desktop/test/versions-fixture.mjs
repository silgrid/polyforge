import { diff } from 'node:util';

export const savedAt = '2026-12-31 14:06';
export const versionNames = versions => versions.map(({ at }, index) =>
  `${at.slice(0, 10).replaceAll('-', '')}.${versions.slice(0, index + 1).filter(row => row.at.slice(0, 10) === at.slice(0, 10)).length}`);
const changes = { '-1': { change: 'add' }, 0: {}, 1: { change: 'remove' } };
const linesOf = text => text ? text.split('\n') : [];
export const changedLines = (before, after) => diff(linesOf(before), linesOf(after)).map(([side, text]) => ({ ...changes[side], text }));
