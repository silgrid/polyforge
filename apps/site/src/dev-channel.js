// This is a visibility hint, not access control: channel files remain public.
(() => {
  const gate = '[data-dev-channel]';
  let generation = 0;
  async function refresh() {
    const current = ++generation;
    const nodes = [...document.querySelectorAll(gate)];
    for (const node of nodes) node.hidden = true;
    const fallback = document.getElementById('ch-rc') || document.getElementById('ch-release');
    if (fallback) fallback.checked = true;
    try {
      if (!location.hash.startsWith('#key=')) return;
      const key = decodeURIComponent(location.hash.slice(5));
      if (!key || key.length > 4096 || !crypto.subtle) return;
      const bytes = new TextEncoder().encode(key);
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
      const response = await fetch('/dev-channel-hashes', { cache: 'no-store' });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain') ||
          Number(response.headers.get('content-length')) > 65536) return;
      const text = await response.text();
      if (text.length > 65536 || !/^(?:[0-9a-f]{64}\n)*$/.test(text)) return;
      if (current === generation && text.split('\n').includes(digest)) {
        for (const node of nodes) node.hidden = false;
      }
    } catch { /* No usable list or crypto: leave dev hidden. */ }
  }
  addEventListener('hashchange', refresh);
  refresh();
})();
