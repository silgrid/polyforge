import type { TableData } from './buckets.ts';
import './charts.css';

export function DataTable({ data }: { data: TableData }) {
  return (
    <div className="dash-twin">
      <table>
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
              {row.map((cell, i) =>
                i === 0 ? <th key={i} scope="row">{cell}</th> : <td key={i}>{cell}</td>,
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
