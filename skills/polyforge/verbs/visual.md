# visual — 图形输出 (`pf help visual`)

Structure is easier to hold on one screen as a picture. When a reply analyses a
system, an architecture, a flow, a comparison or data, draw it.

- **Use `visual` for flows, architectures, comparisons and data charts.** Put a script-free
  HTML fragment (with optional `<style>` and inline `<svg>`) in a ```` ```visual ```` code
  block; the host page renders it directly in the reply, following the active theme. Use a
  ```` ```svg ```` code block when drawing bespoke geometric shapes or free-form paths. Old
  `mermaid` diagrams still render for history only; never draw a new one in `mermaid`.
- **Draw proactively.** Add a diagram unasked when the discussion involves ≥3
  subjects/components, a multi-stage flow, a responsibility or data handoff, a state
  transition, or data with a trend or comparison. Being asked "why no diagram?" counts as a
  miss.
- **Follow theme variables and frameless layout.**
  - Use theme CSS variables, never hard-coded colors: `--text`, `--muted`, `--surface`,
    `--sub`, `--line-solid`, `--r8`, semantic tones `--blue`/`--green`/`--amber`/`--red`
    with matching `-bg`, and chart tones `--chart-0` (grey) through `--chart-4`.
  - Do not write `html`, `body`, or an outer background, border or side padding; let the
    outer wrapper sit flush with the reply. Inner cards that need their own background take
    padding and `var(--r8)` corners.
  - Give charts a fixed pixel height (never viewport height units). Make layouts readable
    down to 360 px wide using `@container` or responsive grids (stack cards vertically on
    narrow screens) and keep text from clipping or overflowing.
  - Keep one structure per diagram; details stay in prose.

**Flow example:**

````markdown
```visual
<style>
.f{container-type:inline-size;font-size:13px;line-height:1.45}
.s{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.n{padding:10px 12px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--surface)}
.n.now{border-color:var(--blue);background:var(--blue-bg)}
.n span{display:block;color:var(--muted);font-size:12px}
@container (max-width:420px){.s{grid-template-columns:minmax(0,1fr)}}
</style>
<div class="f"><div class="s">
  <div class="n"><strong>1. 起草</strong><span>确定范围与验收</span></div>
  <div class="n now"><strong>2. 执行</strong><span>改代码并跑检查</span></div>
  <div class="n"><strong>3. 合入</strong><span>通过审查后合并</span></div>
</div></div>
```
````

**Bar chart example:**

````markdown
```visual
<style>
.c{font-size:13px}.p{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;align-items:end;height:140px;border-bottom:1px solid var(--line-solid)}
.b{display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:4px}
.b span{font-size:12px;line-height:1.2}.b i{width:100%;max-width:40px;border-radius:4px 4px 0 0}
.l{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding-top:4px;text-align:center;color:var(--muted);font-size:12px;line-height:1.35;overflow-wrap:anywhere}
</style>
<div class="c">
  <div class="p">
    <div class="b"><span>120</span><i style="height:32px;background:var(--chart-1)"></i></div>
    <div class="b"><span>198</span><i style="height:52px;background:var(--chart-3)"></i></div>
    <div class="b"><span>264</span><i style="height:70px;background:var(--chart-4)"></i></div>
    <div class="b"><span>436</span><i style="height:112px;background:var(--chart-2)"></i></div>
  </div>
  <div class="l"><span>/sessions</span><span>/files</span><span>/search</span><span>/tickets</span></div>
</div>
```
````
