import { createElement, Fragment, type ReactNode } from 'react';
import type { HistoryTool, HistoryNotice, Message } from '@polyforge/contract';

export type RowRenderers = {
  message(value: Message & { entryId: string }): ReactNode;
  tool(value: HistoryTool): ReactNode;
  notice(value: HistoryNotice): ReactNode;
};
type Row = { [K in keyof RowRenderers]: { kind: K } & Record<K, Parameters<RowRenderers[K]>[0]> }[keyof RowRenderers];

export function RowView({ row, render }: { row: Row; render: RowRenderers }) {
  switch (row.kind) {
    case 'message': return render.message(row.message);
    case 'tool': return render.tool(row.tool);
    case 'notice': return render.notice(row.notice);
  }
}
