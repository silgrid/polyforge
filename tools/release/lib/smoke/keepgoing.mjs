// The smokes' keep-going mode (lib/smoke/keepgoing.mjs; RELFLOW C). dev-release.sh --keep-going exports
// SMOKE_KEEP_GOING=1: a check section that fails is recorded (one FAIL line, onFail for evidence) and the next sections
// still run, so one run lists every stale or failing check; finish() then throws one error naming them all. Without it
// the first failure throws as before. A required section (the login the others need) always throws.
export function checklist({ keepGoing = process.env.SMOKE_KEEP_GOING === '1', log = console.log, onFail } = {}) {
  const failures = [];
  return {
    failures,
    async section(name, fn, { required = false } = {}) {
      try {
        await fn();
        return true;
      } catch (error) {
        if (!keepGoing || required) throw error;
        failures.push({ name, error });
        log(`FAIL ${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 400)}`);
        if (onFail) await Promise.resolve(onFail(name, error)).catch(() => {});
        return false;
      }
    },
    finish() {
      if (failures.length) throw new Error(`${failures.length} 段检查失败：${failures.map(f => f.name).join('、')}`);
    },
  };
}
