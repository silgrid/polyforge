import { ipcRenderer } from 'electron';
import { SUDO_PROMPT, type SetupReview } from '../sudo-prompt/wire.ts';

// No bridge is exported to the page; only this sandboxed preload handles the form.
if (process.isMainFrame) window.addEventListener('DOMContentLoaded', () => {
  const form = document.querySelector<HTMLFormElement>('#approval')!;
  const input = document.querySelector<HTMLInputElement>('#input')!;
  const confirm = document.querySelector<HTMLButtonElement>('#confirm')!;
  const message = document.querySelector<HTMLElement>('#message')!;
  let submitted = false;
  function send(value: Uint8Array | null) {
    submitted = true;
    input.disabled = confirm.disabled = true;
    const reply = ipcRenderer.invoke(SUDO_PROMPT.reply, value);
    value?.fill(0);
    void reply.then(accepted => {
      if (!accepted) message.textContent = '批准已失效，请关闭窗口。';
    }, () => {});
  }
  document.querySelector('#cancel')!.addEventListener('click', () => {
    input.value = '';
    if (!submitted) send(null);
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submitted || input.disabled) return;
    const bytes = new TextEncoder().encode(input.value);
    input.value = '';
    if (!bytes.length || bytes.length > 255 || bytes.some(byte => byte === 0 || byte === 10 || byte === 13)) {
      bytes.fill(0);
      message.textContent = '请输入一行不超过 255 字节的密码。';
      return;
    }
    send(bytes);
  });
  window.addEventListener('pagehide', () => { input.value = ''; }, { once: true });
  void ipcRenderer.invoke(SUDO_PROMPT.review).then((review: SetupReview | null) => {
    if (!review || submitted) return;
    if (review.uninstall) {
      document.title = document.querySelector('h1')!.textContent = '批准卸载并保留数据';
      document.querySelector('#scope')!.textContent = '本次批准只用于停用并撤下该主机的系统服务。';
    }
    document.querySelector('#review')!.textContent = `${review.user}@${review.host}:${review.port}\n` +
      `SSH 指纹：${review.fingerprint}\nUID：${review.uid}，主目录：${review.home}\n` +
      (review.uninstall ? `当前版本：${review.version}` :
        `制品：${review.version} · ${review.platform}（最低客户端 ${review.minClient}）\nSHA-256：${review.sha256}`);
    input.disabled = confirm.disabled = false;
    input.focus();
  }, () => {});
}, { once: true });
