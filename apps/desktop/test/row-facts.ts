// carries: apps/desktop/test/session-list.spec.ts
import type { Locator } from '@playwright/test';

export const factProblems = (rows: Locator, mayEnd: RegExp) => rows.evaluateAll((items, pattern) => items.flatMap(item => {
  const meta = item.querySelector('.shell-session-meta');
  if (!meta) return [];
  const problems: string[] = [];
  const row = item.getBoundingClientRect();
  const ends = new RegExp(pattern);
  const under = (box: DOMRect) => [...item.querySelectorAll('.shell-session-pin, .shell-group-menu')]
    .map(button => button.getBoundingClientRect())
    .some(edge => edge.width && box.right > edge.left + 1 && box.top < edge.bottom - 1 && edge.top < box.bottom - 1);
  if (under(item.querySelector('.shell-session-title')!.getBoundingClientRect())) {
    problems.push('the title: under a button');
  }
  const name = meta.textContent!;
  const box = meta.getBoundingClientRect();
  if (meta.scrollWidth > meta.clientWidth + 1 && !ends.test(name)) {
    problems.push(`${name}: cut`);
  }
  if (box.right > row.right + 1 || box.bottom > row.bottom + 1) {
    problems.push(`${name}: outside`);
  }
  for (let above = meta.parentElement; above && above !== item; above = above.parentElement) {
    const edge = above.getBoundingClientRect();
    if (getComputedStyle(above).overflow !== 'visible' && (box.right > edge.right + 1 || box.bottom > edge.bottom + 1)) {
      problems.push(`${name}: hidden`);
    }
  }
  if (under(box)) {
    problems.push(`${name}: under a button`);
  }
  return problems;
}), mayEnd.source);
