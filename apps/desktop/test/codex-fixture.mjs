import { codexEfforts } from '@polyforge/contract';

const link = 'https://auth.openai.com/codex/device';
const code = 'ABCD-12345';
const keyStep = '填 API key，点「提交」。';
const codeStep = `打开链接，输入设备码；或者${keyStep}`;
export const codexModels = [
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: [...codexEfforts] },
  { id: 'gpt-6.1-luna', name: 'GPT-6.1 Luna', efforts: ['low', 'medium', 'high'] },
];

/** `ready` says whether Codex is installed; options: account 'chatgpt' | 'api-key', noCode (why there is no device code), models (null: unreadable). */
export function createCodex({ account, noCode, models = codexModels } = {}, ready) {
  let signIn;
  let serial = 0;
  let interval = 60;
  const picks = new Map();
  const at = ms => new Date(Date.now() + ms).toISOString();

  const accounts = () => ({ accounts: [{ id: 'default', ...(!ready() ? { state: 'unavailable', reason: '主机未找到可用的 Codex。' }
    : !account ? { state: 'signed-out' }
    : account === 'api-key' ? { state: 'signed-in', credential: 'api-key' }
    : { state: 'signed-in', credential: 'login', detail: 'me@example.com · Plus' }) }] });
  const quota = () => ({ supported: true, interval, ...(interval && { nextAt: at(interval * 60_000) }), accounts: !account ? {} : { default: account === 'api-key'
    ? { status: 'unavailable', checkedAt: at(0), meters: [] }
    : { status: 'ok', checkedAt: at(0), dataAt: at(0), meters: [
      { type: 'limit', id: 'primary', label: '5 小时', usedPercent: 12, resetsAt: at(3 * 3_600_000) },
      { type: 'limit', id: 'secondary', label: '每周', usedPercent: 34, resetsAt: at(4 * 86_400_000) }] } } });
  const settle = (state, message, next = account) => {
    signIn = { id: signIn.id, state, message };
    account = next;
    return signIn;
  };
  const refuse = (error, status = 409) => [{ error }, status];

  function read(id) {
    if (!signIn || signIn.id !== id) return refuse('未找到此次 Codex 登录。', 404);
    if (signIn.submitted) return [settle('done', 'Codex 登录完成。', 'api-key')];
    if (signIn.state === 'running' && !signIn.link) Object.assign(signIn, noCode
      ? { message: `拿不到设备码：${noCode}。可以先在 ChatGPT 的安全设置里打开设备码登录，或在下面填 API key。` } : { link, code, message: codeStep });
    return [signIn];
  }
  function act({ action, id }) {
    const running = signIn?.state === 'running';
    if (action === 'start') {
      if (!ready()) return refuse('主机未找到可用的 Codex。', 503);
      if (!running) signIn = { id: `codex-login-${++serial}`, state: 'running', message: keyStep, input: true };
      return [signIn];
    }
    if (action === 'sign-out') {
      if (running) return refuse('另一次 Codex 登录仍在进行。');
      account = undefined;
      return [accounts()];
    }
    if (!signIn || signIn.id !== id) return refuse('未找到此次 Codex 登录。', 404);
    if (action === 'cancel') return [running ? settle('cancelled', '已取消 Codex 登录。') : signIn];
    if (!running || signIn.submitted) return refuse('Codex 当前不接受登录输入。');
    signIn = { id, state: 'running', message: '已提交，正在等待 Codex。', submitted: true };
    return [{ id, state: signIn.state, message: signIn.message }];
  }

  return {
    /** What the user or OpenAI does elsewhere: 'approve' the device code, or 'refuse' it. */
    outside(event) {
      if (event === 'approve') settle('done', 'Codex 登录完成。', 'chatgpt');
      else settle('failed', 'Codex 登录失败。');
    },
    settings: read => !ready() || read.harnessCatalogs?.codex ? read : models
      ? { ...read, harnessCatalogs: { ...read.harnessCatalogs, codex: models } }
      : { ...read, issues: { ...read.issues, codexModels: '无法读取 Codex 模型目录。' } },
    options(row, change, catalog) {
      const requested = { ...picks.get(row.id), ...change };
      picks.set(row.id, requested);
      const model = models?.find(({ id }) => id === requested.model?.id) ?? models?.[0];
      return { requested, runtime: { ...(model && { model: { id: model.id }, efforts: model.efforts }) }, locked: row.running,
        ...(catalog && { catalog: models && { models, defaultModel: { id: models[0].id } } }) };
    },
    route(method, pathname, searchParams, input) {
      const part = /^\/api\/settings\/accounts\/codex(\/sign-in|\/quota)?$/.exec(pathname);
      if (!part) return;
      if (part[1] === '/sign-in') return method === 'POST' ? act(input) : read(searchParams.get('id'));
      if (!part[1]) return [accounts()];
      if (method === 'POST' && input.interval !== undefined) interval = input.interval;
      return [quota()];
    },
  };
}
