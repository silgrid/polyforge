// "复制" buttons: copy the text of the element named by data-copy. Progressive enhancement; the command text is
// also selectable (user-select: all). Same-origin file because the CSP forbids inline scripts.
document.addEventListener('click', async event => {
  const button = event.target.closest('button[data-copy]');
  if (!button) return;
  const text = document.getElementById(button.dataset.copy)?.textContent ?? '';
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById(button.dataset.copy));
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const label = button.textContent;
  button.textContent = copied ? '已复制' : '已选中，按 ⌘C 复制';
  setTimeout(() => { button.textContent = label; }, 1600);
});
