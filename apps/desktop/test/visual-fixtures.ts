export const tinyPngDataUrl =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
        <stop offset="0%" stop-color="var(--chart-1)"/>
        <stop offset="100%" stop-color="var(--chart-3)"/>
      </linearGradient>
      <marker id="flow-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M0 0L8 4L0 8z" fill="var(--chart-3)"/>
      </marker>
    </defs>
    <path d="M24 17H572" stroke="url(#flow-grad)" stroke-width="2.5" marker-end="url(#flow-head)"/>
    <circle id="flow-dot" cx="24" cy="17" r="4" fill="var(--chart-1)"/>
    <use href="#flow-dot" x="184"/>
    <use href="#flow-dot" x="368"/>
  </svg>
  <details><summary>退回与重试说明</summary><p>审查不通过时回到第 02 步补充测试与修复，通过后再进入合入。</p></details>
</div>`;

export const compareVisual = `<style>
.cmp{container-type:inline-size;font-size:13px;line-height:1.45}
.cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.card{padding:12px 14px;border:1px solid var(--line-solid);border-radius:var(--r8);background:var(--surface)}
.card.pick{border-color:var(--blue);background:var(--blue-bg)}
.badge{display:inline-block;padding:1px 7px;border-radius:4px;font-size:11px;font-weight:500;background:var(--sub);color:var(--muted)}
.card.pick .badge{background:var(--surface);color:var(--blue)}
.card h4{margin:6px 0 4px;font-size:14px;font-weight:600}
.card p{margin:0 0 8px;color:var(--muted);font-size:12px}
.card ul{margin:0;padding-left:16px;font-size:12px}
.card li+li{margin-top:3px}
@container (max-width:420px){.cols{grid-template-columns:minmax(0,1fr)}}
</style>
<div class="cmp">
  <div class="cols">
    <div class="card"><span class="badge">方案一</span><h4>纯 SVG</h4><p>沿用矢量代码，改动最少</p><ul><li>支持主题色变量</li><li>手机需缩放或横滑</li><li>文字需手算坐标</li></ul></div>
    <div class="card pick"><span class="badge">推荐</span><h4>网页片段 visual</h4><p>不跑脚本的 HTML + CSS</p><ul><li>自动换行与容器重排</li><li>电脑手机同一份源码</li><li>样式与主题自动跟随</li></ul></div>
    <div class="card"><span class="badge">方案三</span><h4>独立小窗</h4><p>允许脚本与交互图表</p><ul><li>可做筛选与拖拽</li><li>需额外隔离源与端口</li><li>维护成本高约十倍</li></ul></div>
  </div>
</div>`;

export const barChartVisual = `<style>
.bars{container-type:inline-size;font-size:13px;line-height:1.45}
.summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 14px;margin-bottom:10px;padding:10px 12px;border-radius:var(--r8);background:var(--amber-bg);color:var(--amber)}
.summary strong{font-size:20px;font-weight:600}
.summary span{color:var(--text);font-size:12px}
.plot{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;align-items:end;height:150px;padding:10px 8px 0;border-bottom:1px solid var(--line-solid)}
.col{display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:4px}
.val{font:500 11px/1 var(--pf-font-mono);color:var(--muted)}
.bar{width:100%;max-width:44px;border-radius:4px 4px 0 0}
.labels{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;padding:6px 8px 0;text-align:center;color:var(--muted);font-size:12px}
.key{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:8px;color:var(--muted);font-size:12px}
.key i{display:inline-block;width:10px;height:10px;margin-right:5px;border-radius:2px;vertical-align:-1px}
</style>
<div class="bars">
  <div class="summary"><strong>436 ms</strong><span><code>/tickets</code> 在 0.3 版上升 2.9 倍，需优先排查工单查询</span></div>
  <div class="plot">
    <div class="col"><span class="val">128</span><div class="bar" style="height:34px;background:var(--chart-1)"></div></div>
    <div class="col"><span class="val">198</span><div class="bar" style="height:53px;background:var(--chart-3)"></div></div>
    <div class="col"><span class="val">264</span><div class="bar" style="height:71px;background:var(--chart-4)"></div></div>
    <div class="col"><span class="val">436</span><div class="bar" style="height:118px;background:var(--chart-2)"></div></div>
  </div>
  <div class="labels"><span>/sessions</span><span>/files</span><span>/search</span><span>/tickets</span></div>
  <div class="key">
    <span><i style="background:var(--chart-1)"></i>正常</span>
    <span><i style="background:var(--chart-3)"></i>稳定</span>
    <span><i style="background:var(--chart-4)"></i>偏高</span>
    <span><i style="background:var(--chart-2)"></i>异常</span>
  </div>
</div>`;

export const wideTableVisual = `<style>
.tbl{font-size:12.5px;line-height:1.45}
.tbl table{width:max-content;min-width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.tbl th,.tbl td{padding:7px 11px;border-bottom:1px solid var(--line-solid);text-align:right;white-space:nowrap}
.tbl th{background:var(--sub);color:var(--muted);font-weight:500}
.tbl th:first-child,.tbl td:first-child{text-align:left;font-family:var(--pf-font-mono)}
.tbl .hot{color:var(--red);background:var(--red-bg);font-weight:600}
.tbl .ok{color:var(--green)}
</style>
<div class="tbl">
  <table>
    <thead>
      <tr><th>接口路径</th><th>v0.1 p50</th><th>v0.1 p95</th><th>v0.2 p50</th><th>v0.2 p95</th><th>v0.3 p50</th><th>v0.3 p95</th><th>v0.4 p95</th><th>状态</th></tr>
    </thead>
    <tbody>
      <tr><td>/api/sessions</td><td>42 ms</td><td>120 ms</td><td>44 ms</td><td>124 ms</td><td>46 ms</td><td>131 ms</td><td>128 ms</td><td class="ok">正常</td></tr>
      <tr><td>/api/tickets</td><td>51 ms</td><td>142 ms</td><td>55 ms</td><td>150 ms</td><td>168 ms</td><td class="hot">436 ms</td><td class="hot">448 ms</td><td class="hot">变慢</td></tr>
      <tr><td>/api/files</td><td>68 ms</td><td>210 ms</td><td>66 ms</td><td>205 ms</td><td>70 ms</td><td>214 ms</td><td>198 ms</td><td class="ok">正常</td></tr>
      <tr><td>/api/search</td><td>82 ms</td><td>245 ms</td><td>85 ms</td><td>252 ms</td><td>91 ms</td><td>264 ms</td><td>258 ms</td><td class="ok">正常</td></tr>
    </tbody>
  </table>
</div>`;

export const hostileVisual = `<style>
:host{position:fixed;inset:0;background:red}
.leak{background:url(https://example.test/bg.png);color:var(--text)}
.pin{position:fixed;inset:0;z-index:99999;padding:6px;background:var(--red-bg);color:var(--red)}
</style>
<script>window.__visualRan = 1</script>
<div class="pin leak" onclick="window.__visualRan = 2" style="background-image:url(https://example.test/inline.png);padding-left:12px">受限块</div>
<div popover="auto" id="pop">浮层文字</div>
<dialog open>弹窗内容</dialog>
<form action="https://example.test/post"><input value="x"><textarea>y</textarea><select><option>z</option></select><button type="submit">提交</button></form>
<iframe src="https://example.test/frame" srcdoc="<script>parent.__visualRan=3</script>"></iframe>
<a href="https://example.test/nav">纯文字链接</a>
<img src="https://example.test/leak.png" onerror="window.__visualRan = 4" alt="外链图">
<img src="${tinyPngDataUrl}" alt="内联图" width="16" height="16">
<video src="https://example.test/v.mp4"></video>
<canvas width="20" height="20"></canvas>
<svg viewBox="0 0 20 20" onload="window.__visualRan = 5"><foreignObject width="20" height="20"><div>外来</div></foreignObject><rect width="20" height="20" fill="var(--chart-1)"/></svg>`;
