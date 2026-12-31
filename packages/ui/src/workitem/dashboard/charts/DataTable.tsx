import type { TableData } from './buckets.ts';
import './charts.css';

export interface DataTableProps {
  data: TableData;
  label?: string;
}

export function DataTable({ data, label }: DataTableProps) {
  return (
    <div className="dash-twin">
      <table aria-label={label}>
        <thead>
          <tr>
            {data.headers.map((head, index) => (
              <th key={`${head}-${index}`} scope="col">{head}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) =>
                cellIndex === 0
                  ? <th key={cellIndex} scope="row">{cell}</th>
                  : <td key={cellIndex}>{cell}</td>,
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
