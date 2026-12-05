// boot-fatal.spec.ts: stands in for App.tsx and throws while rendering, as a broken first screen would.
export function App(): never {
  throw new Error('渲染时出错的组件');
}
