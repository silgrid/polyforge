// carries: apps/desktop/test/agent-spawn.spec.ts, apps/desktop/test/session-list.spec.ts
import type { Locator } from '@playwright/test';

/** What is wrong with a row: its title under a button; in the line of facts below it a text cut, over another or outside the row, a Harness away from the right edge. `mayEnd`: texts that may end in 「…」. */
export const factProblems = (rows: Locator, mayEnd: RegExp) => rows.evaluateAll((items, pattern) => items.flatMap(item => {
  const facts = item.querySelector('.session-facts');
  if (!facts) return [];
  const problems: string[] = [], line = facts.getBoundingClientRect(), row = item.getBoundingClientRect(), ends = new RegExp(pattern);
  const under = (box: DOMRect) => [...item.querySelectorAll('.shell-session-pin, .shell-group-menu, .session-running-started > button + button')]
    .map(button => button.getBoundingClientRect()).some(edge => edge.width && box.right > edge.left + 1 && box.top < edge.bottom - 1 && edge.top < box.bottom - 1);
  if (under(item.querySelector('.shell-session-title, .session-running-name')!.getBoundingClientRect())) problems.push('the title: under a button');
  const texts = [...facts.children].map(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return { element, name: element.textContent!, box: element.getBoundingClientRect(), lines: [...range.getClientRects()] };
  });
  for (const { element, name, box, lines } of texts) {
    if (element.scrollWidth > element.clientWidth + 1 && !ends.test(name)) problems.push(`${name}: cut`);
    if (box.right > line.right + 1 || box.right > row.right + 1 || box.bottom > row.bottom + 1) problems.push(`${name}: outside`);
    for (let above = element.parentElement; above && above !== item; above = above.parentElement) {
      const edge = above.getBoundingClientRect();
      if (getComputedStyle(above).overflow !== 'visible' && (box.right > edge.right + 1 || box.bottom > edge.bottom + 1)) problems.push(`${name}: hidden`);
    }
    for (const other of texts) {
      if (other.element !== element && box.left < other.box.right - 1 && other.box.left < box.right - 1
        && box.top < other.box.bottom - 1 && other.box.top < box.bottom - 1) problems.push(`${name}: over ${other.name}`);
    }
    if (under(box)) problems.push(`${name}: under a button`);
    if (element === facts.lastElementChild && lines.some(({ right }) => Math.abs(right - line.right) > 2)) problems.push(`${name}: not at the right`);
  }
  return problems;
}), mayEnd.source);
