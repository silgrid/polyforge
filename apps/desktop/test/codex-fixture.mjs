import { codexEfforts } from '@polyforge/contract';

const prompts = {
  link: { link: 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=fixture',
    input: true, message: '点链接登录。登录后网页会打不开，这是正常的：复制它的整条网址，贴到下面。' },
  code: { link: 'https://auth.openai.com/codex/device', code: 'ABCD-12345',
    message: '打开下面的网页，输入设备码。\n网页要你联系管理员的话，改选「打开链接」。' },
};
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
    signIn = { id: signIn.id, way: signIn.way, state, message };
    account = next;
    return signIn;
  };
  const refuse = (error, status = 409) => [{ error }, status];

  function read(id) {
    if (!signIn || signIn.id !== id) return refuse('未找到此次 Codex 登录。', 404);
    const { state, way, submitted } = signIn;
    if (submitted?.includes('error=')) return [settle('failed', 'Codex 登录失败：Login server error: Sign-in failed: The user denied。')];
    if (submitted) return [settle('done', 'Codex 登录完成。', way === 'key' ? 'api-key' : 'chatgpt')];
    if (state === 'running' && way === 'code' && noCode) return [settle('failed', `Codex 登录失败：${noCode}。可以改选「打开链接」。`)];
    if (state === 'running') Object.assign(signIn, prompts[way]);
    return [signIn];
  }
  function act({ action, id, way, input }) {
    const running = signIn?.state === 'running';
    if (action === 'start') {
      if (!ready()) return refuse('主机未找到可用的 Codex。', 503);
      if (!running) signIn = { id: `codex-login-${++serial}`, way, state: 'running', ...(way === 'key' ? { message: '', input: true } : { message: '正在启动 Codex 登录…' }) };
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
    if (signIn.way === 'link' && !/[?&](code|error)=.*&state=fixture$/.test(input)) {
      return refuse('这不是这次登录的网址。请复制登录后停住的那一页的整条网址，再贴一次。', 400);
    }
    const answer = { id, way: signIn.way, state: 'running', message: '已提交，正在等待 Codex。' };
    signIn = { ...answer, submitted: input };
    return [answer];
  }

  return {
    /** What the user or OpenAI does elsewhere: 'approve' the sign-in, 'refuse' it, or 'restart' it from another page. */
    outside(event) {
      if (event === 'restart') return act({ action: 'cancel', id: signIn.id }) && act({ action: 'start', way: 'code' });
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
