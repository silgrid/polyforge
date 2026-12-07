// The medians of run.sh's results, one line per protocol and scenario: how often the bar showed and for how long, how
// soon it cleared and a message made its round trip after the path came back, the event stream's opens, and what the
// host received (duplicates, losses).
//   node summary.mjs <out>
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
const median = values => {
  const sorted = values.filter(value => value !== null && value !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};
const seconds = ms => ms === null ? '—' : (ms / 1000).toFixed(1);
const groups = new Map();
for (const name of readdirSync(out).filter(file => file.endsWith('.json')).sort()) {
  const match = /^(h[12])r\d+-(\w+)\.json$/.exec(name);
  if (!match) continue;
  let run;
  try { run = JSON.parse(readFileSync(join(out, name), 'utf8')); } catch { continue; }
  const key = `${match[1]} ${match[2]}`;
  groups.set(key, [...groups.get(key) ?? [], run]);
}
console.log('proto scenario n | bar shown | bar s (median) | cleared after s | round trip after s | stream opens | dupes | lost');
for (const [key, runs] of groups) {
  const shown = runs.filter(run => run.barDowns.length).length;
  const barMs = median(runs.map(run => run.barDowns.reduce((sum, down) => sum + down.ms, 0)));
  const cleared = median(runs.map(run => run.recovery?.barClearMs));
  const trip = median(runs.map(run => run.recovery ? run.recovery.tripMs : median(run.trips.slice(1).map(item => item.ms))));
  const opens = median(runs.map(run => run.streamOpens));
  const dupes = runs.reduce((sum, run) => sum + (run.dupes ?? 0), 0);
  const lost = runs.reduce((sum, run) => sum + Math.max(0, run.trips.length - (run.sentCount ?? 0)), 0);
  console.log(`${key} ${runs.length} | ${shown}/${runs.length} | ${seconds(barMs)} | ${seconds(cleared)} | ${seconds(trip)} | ${opens} | ${dupes} | ${lost}`);
}
