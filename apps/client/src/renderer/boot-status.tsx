// The page's side of the boot marker (README「页面启动标记」; boot-guard.js keeps it): <BootStatus> around everything
// main.tsx renders reports the first screen rendered (ready), and catches a render error that would empty the page
// (fatal 'render', at any time: React unmounts the whole tree on an error no boundary below caught).
import { Component, useEffect } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

type BootGuard = { ready(): void; fatal(code: string, message: unknown): void };
const guard = () => (window as Window & { __pfBoot?: BootGuard }).__pfBoot;

/** Committed with the first screen: its effect runs once everything rendered with it did. */
function BootReady() {
  useEffect(() => guard()?.ready(), []);
  return null;
}

export class BootStatus extends Component<{ children: ReactNode }, { failed?: string }> {
  state: { failed?: string } = {};

  static getDerivedStateFromError(error: unknown) {
    return { failed: error instanceof Error ? error.message || error.name : String(error) };
  }

  componentDidCatch(error: unknown, _info: ErrorInfo) {
    guard()?.fatal('render', error);
  }

  render() {
    // The guard shows the 「页面无法启动」 screen; a page served without it (never from a build) keeps a line here.
    if (this.state.failed !== undefined) return guard() ? null : <main role="alert">Polyforge 页面无法启动：{this.state.failed}</main>;
    return <>{this.props.children}<BootReady /></>;
  }
}
