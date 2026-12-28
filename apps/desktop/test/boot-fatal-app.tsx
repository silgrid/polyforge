// Stands in for App.tsx in boot-fatal.spec.ts, as a broken first screen would.
export function App(): never {
  throw new Error('渲染时出错的组件');
}
