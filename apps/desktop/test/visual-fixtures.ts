import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function skillVisualExamples(): string[] {
  const text = readFileSync(resolve(process.cwd(), '../../skills/output-format/SKILL.md'), 'utf8');
  const start = text.indexOf('## 图形输出');
  const end = text.indexOf('\n## ', start + 4);
  const section = text.slice(start, end >= 0 ? end : undefined);
  return [...section.matchAll(/```visual\n([\s\S]*?)\n```/g)].map(match => match[1]!);
}

export const flowVisual = `<style>
.flow{container-type:inline-size;font-size:13px;line-height:1.45}
.steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.step{padding:10px 12px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--surface)}
.step em{display:block;margin-bottom:4px;color:var(--muted);font:500 11px/1.3 var(--pf-font-mono)}
.step strong{display:block;font-weight:600}
.step span{display:block;margin-top:2px;color:var(--muted);font-size:12px}
.step.now{border-color:var(--blue);background:var(--blue-bg)}
.step.now em{color:var(--blue)}
.step.ok{border-color:var(--green);background:var(--green-bg)}
.step.ok em{color:var(--green)}
.arrow{display:block;width:100%;height:34px;margin:8px 0}
details{margin-top:8px;padding:8px 12px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--sub);font-size:12px}
summary{cursor:pointer;font-weight:500}
details p{margin:6px 0 0;color:var(--muted)}
@container (max-width:420px){.steps{grid-template-columns:minmax(0,1fr)}}
</style>
<div class="flow">
  <div class="steps">
    <div class="step"><em>01</em><strong>起草</strong><span>写清范围与验收</span></div>
    <div class="step now"><em>02</em><strong>执行</strong><span>改代码并跑检查</span></div>
    <div class="step"><em>03</em><strong>审查</strong><span>核对边界与回归</span></div>
    <div class="step ok"><em>04</em><strong>合入</strong><span>更新文档与说明</span></div>
  </div>
  <svg class="arrow" viewBox="0 0 600 34" fill="none">
    <defs>
      <linearGradient id="flow-grad" gradientUnits="userSpaceOnUse" x1="24" y1="17" x2="572" y2="17">
        <stop offset="0%" stop-color="var(--chart-1)"/><stop offset="100%" stop-color="var(--chart-3)"/>
      </linearGradient>
      <marker id="flow-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M0 0L8 4L0 8z" fill="var(--chart-3)"/>
      </marker>
    </defs>
    <path d="M24 17H572" stroke="url(#flow-grad)" stroke-width="2.5" marker-end="url(#flow-head)"/>
    <circle id="flow-dot" cx="24" cy="17" r="4" fill="var(--chart-1)"/>
    <use href="#flow-dot" x="184"/><use href="#flow-dot" x="368"/>
  </svg>
  <details><summary>退回与重试说明</summary><p>审查不通过时回到第 02 步补充测试与修复，通过后再进入合入。</p></details>
</div>`;

const cols = ['接口路径', 'v0.1 p50', 'v0.1 p95', 'v0.2 p50', 'v0.2 p95', 'v0.3 p50', 'v0.3 p95', 'v0.4 p50', 'v0.4 p95', 'v0.5 p50', 'v0.5 p95', 'v0.6 p50', 'v0.6 p95', 'p99 峰值', '错误率', 'QPS', '峰值并发', '缓存命中', '状态'];
const rows = [
  ['/api/sessions', '42 ms', '120 ms', '44 ms', '124 ms', '46 ms', '131 ms', '45 ms', '128 ms', '43 ms', '125 ms', '44 ms', '126 ms', '188 ms', '0.01%', '182', '24', '94%', '正常'],
  ['/api/tickets', '51 ms', '142 ms', '55 ms', '150 ms', '168 ms', '436 ms', '174 ms', '448 ms', '170 ms', '442 ms', '165 ms', '430 ms', '612 ms', '0.42%', '96', '38', '61%', '变慢'],
  ['/api/files', '68 ms', '210 ms', '66 ms', '205 ms', '70 ms', '214 ms', '65 ms', '198 ms', '64 ms', '195 ms', '66 ms', '201 ms', '294 ms', '0.02%', '140', '19', '89%', '正常'],
];
export const wideTableVisual = `<style>
.tbl{font-size:12.5px;line-height:1.45}
.tbl table{width:max-content;min-width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.tbl th,.tbl td{padding:7px 11px;border-bottom:1px solid var(--line-solid);text-align:right;white-space:nowrap}
.tbl th{background:var(--sub);color:var(--muted);font-weight:500}
.tbl th:first-child,.tbl td:first-child{text-align:left;font-family:var(--pf-font-mono)}
</style>
<div class="tbl"><table><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(v => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
