// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx
// How often a long session's messages render.

type Counts = { commits: number; completed: number; streaming: number; transcripts: number; keys: string[] };
declare global { interface Window { __renderCounts: Counts; __renderWalk: boolean } }

/** A stand-in for React DevTools' global hook: React's production build reports each commit to it. */
export function installRenderHook() {
  const counts = { commits: 0, completed: 0, streaming: 0, transcripts: 0, keys: [] as string[] };
  window.__renderCounts = counts;
  window.__renderWalk = true;
  // The fibers of the last committed tree: one found again was not rendered in this commit, nor was anything under it.
  let previous = new WeakSet<object>();
  type Fiber = { tag: number; flags: number; alternate: Fiber | null; child: Fiber | null; sibling: Fiber | null; return: Fiber | null; stateNode: unknown };
  const component = new Set([0, 1, 11, 14, 15]); // function, class, forwardRef, memo, simple memo
  const hook = {
    supportsFiber: true, isDisabled: false, renderers: new Map(),
    inject(renderer: unknown) { hook.renderers.set(hook.renderers.size + 1, renderer); return hook.renderers.size; },
    checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, setStrictMode() {},
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      counts.commits++;
      if (!window.__renderWalk) return;
      const seen = new WeakSet<object>();
      const stack: Fiber[] = [root.current];
      while (stack.length) {
        const fiber = stack.pop()!;
        seen.add(fiber);
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
        const node = fiber.stateNode;
        if (fiber.tag !== 5 || !(node instanceof HTMLElement) || !node.matches('article.session-message, section.session-tools')) continue;
        let owner = fiber.return;
        while (owner && !component.has(owner.tag)) owner = owner.return;
        // PerformedWork (flag 1): the component ran, rather than bailing out.
        if (!owner || previous.has(owner) || (owner.alternate !== null && !(owner.flags & 1))) continue;
        if (node.tagName === 'SECTION') counts.transcripts++;
        else if (node.dataset.streaming !== undefined) counts.streaming++;
        else {
          counts.completed++;
          if (node.dataset.messageKey) counts.keys.push(node.dataset.messageKey);
        }
      }
      previous = seen;
    },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true });
}

export type Row = [string, Record<string, unknown>];
const at = (n: number) => Date.UTC(2026, 11, 1, 2, 0, 0) + n * 1_000;
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** About 500 messages over 240 turns, every tenth turn with a reply and a tool call in its process. */
export function longHistory(): Row[] {
  const rows: Row[] = [];
  for (let turn = 0; turn < 240; turn++) {
    rows.push([`u${turn}`, { role: 'user', content: `第 ${turn} 个问题：核对模块 ${turn}`, timestamp: at(turn * 10) }]);
    if (turn % 10 === 0) {
      rows.push([`p${turn}`, { role: 'assistant', content: `先查看模块 ${turn}。`, timestamp: at(turn * 10 + 1) }]);
      rows.push([`t${turn}`, { type: 'tool', toolKey: key(turn), toolName: 'Bash', ended: true, isError: false, output: 'ok',
        args: { command: `npm test -- ${turn}` } }]);
    }
    rows.push([`a${turn}`, { role: 'assistant', timestamp: at(turn * 10 + 5), content:
      `**模块 ${turn}** 已核对：\n\n- 接口一致\n- 测试 ${turn} 项通过\n\n\`\`\`ts\nconst module${turn} = ${turn};\n\`\`\`\n\n详见 [说明](https://example.com/${turn})。` }]);
  }
  return rows;
}
