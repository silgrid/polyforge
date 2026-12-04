// eld.mjs — the G7 rig's event-loop-delay probe (polyforge#286 dev.29 E6; not product code): `node --import` it into
// the station under measurement. Every second it appends one window ({at, p50, p99, max, mean, count} in ms) to
// $E6_ELD_OUT; once $E6_ELD_OUT.start exists it also keeps one cumulative histogram, written (as {"total": …}) when
// $E6_ELD_OUT.stop appears. Nothing else of the station changes.
import { appendFileSync, existsSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const out = process.env.E6_ELD_OUT;
if (out) {
  const ms = (ns) => Math.round(ns / 1e4) / 100;
  const stats = (h) => ({ p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max), mean: ms(h.mean), count: h.count });
  const win = monitorEventLoopDelay({ resolution: 10 });
  win.enable();
  let total = null;
  let done = false;
  const t = setInterval(() => {
    appendFileSync(out, JSON.stringify({ at: new Date().toISOString(), ...stats(win) }) + '\n');
    win.reset();
    if (total === null && existsSync(out + '.start')) {
      total = monitorEventLoopDelay({ resolution: 10 });
      total.enable();
    }
    if (total !== null && !done && existsSync(out + '.stop')) {
      done = true;
      appendFileSync(out, JSON.stringify({ total: stats(total) }) + '\n');
    }
  }, 1000);
  t.unref();
}
