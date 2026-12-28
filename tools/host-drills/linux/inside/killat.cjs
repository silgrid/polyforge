// Kills (-9) the process of a host operation the moment it reaches a step. Arguments: the path of host-op.json, the step.
const { readFileSync } = require('node:fs'); const [, , file, step] = process.argv, end = Date.now() + 120000;
while (Date.now() < end) { try { const s = JSON.parse(readFileSync(file, 'utf8')); if (s.step === step && s.phase === 'running') { process.kill(s.pid, 'SIGKILL'); console.log('killed ' + s.id + ' at ' + s.step); process.exit(0); } } catch {} }
console.log('missed'); process.exit(1);
