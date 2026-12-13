import { healthChecks, type HealthCheck } from '@polyforge/contract';

const descriptions = new Map<string, HealthCheck>(healthChecks.doctor.map(check => [check.name, check]));

export function doctorPresentation(name: string, status: 'pass' | 'skip' | 'warn' | 'fail', detail: string) {
  const entry = descriptions.get(name);
  const bad = status === 'warn' || status === 'fail';
  const summary = status === 'skip' ? '未检查：前置条件不满足，见原文。'
    : bad ? entry?.fix?.[status] ?? entry?.fix?.warn ?? entry?.fix?.fail ?? '见原文。'
      : name === 'pf build' ? detail : '正常';
  return { title: entry?.title ?? name, group: entry?.group ?? 'host', summary, action: bad ? entry?.action : undefined };
}
