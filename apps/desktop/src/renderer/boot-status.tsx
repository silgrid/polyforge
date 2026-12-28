import { Component, useEffect } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

type BootGuard = { ready(): void; fatal(code: string, message: unknown): void };
const guard = () => (window as Window & { __pfBoot?: BootGuard }).__pfBoot;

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
    if (this.state.failed !== undefined) return guard() ? null : <main role="alert">Polyforge 页面无法启动：{this.state.failed}</main>;
    return <>{this.props.children}<BootReady /></>;
  }
}
