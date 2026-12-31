import type { TableData } from './buckets.ts';
import './charts.css';

export function DataTable({ data, label }: { data: TableData; label?: string }) {
  return (
    <div className="dash-twin">
      <table aria-label={label}>
        <thead>
          <tr>
            {data.headers.map((head, index) => <th key={`${head}-${index}`} scope="col">{head}</th>)}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, i) => (i === 0 ? <th key={i} scope="row">{cell}</th> : <td key={i}>{cell}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
