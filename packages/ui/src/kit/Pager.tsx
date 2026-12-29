import { rangeText } from './page-range.ts';
import { Button } from './ui/index.ts';
import './pager.css';

export function Pager({ page, shown, perPage, total, more, onTurn }: {
  page: number; shown: number; perPage: number; total?: string; more: boolean; onTurn: (page: number) => void;
}) {
  return <div className="pf-pager">
    <span>{rangeText(page, shown, perPage, total)}</span>
    <Button size="small" disabled={page === 0} onClick={() => onTurn(page - 1)}>上一页</Button>
    <Button size="small" disabled={!more} onClick={() => onTurn(page + 1)}>下一页</Button>
  </div>;
}
