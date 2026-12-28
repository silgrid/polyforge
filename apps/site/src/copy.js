// The 「复制」 buttons. A file of its own because the CSP forbids inline scripts; without it the text is still selectable.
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
