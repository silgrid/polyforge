import { failure } from '@polyforge/kernel';

// The 网页 tab's frame page: /frame/?to=<address> on a preview origin (origins.ts), the iframe the host page shows
// (renderer WebTab.tsx); the address is a dev server's /preview/<port><path> or a static page's /files/<workspace>/….
// It holds the shown page in a frame of its own origin, so it can read what the host page, of another origin, cannot —
// the shown page's address, its title, the host's own error page (its pf-preview-error marker) — and tells the host page
// by postMessage; it moves the shown page back, forward, to a reload or to another path of the same port, or of the
// same static folder or file, when the host page asks. A click on a static page's picture sends the host page that
// picture to zoom. The shown page shares its origin and may write the same messages: the host page takes them as what to show, never as a command (WebTab.tsx checks the path).
//
// Only the host origin it belongs to may frame it (frame-ancestors) or command it (the message's origin and source).
// Step agents: no, as every path of a preview origin: it answers only behind the host login (station.ts).

/** What /frame/ and /frame/frame.js answer; anything else under /frame/ is 404. */
export function frame(pathname: string, home: URL) {
  let type: string;
  let body: string;
  const headers: Record<string, string> = {};
  if (pathname === '/frame/') {
    type = 'text/html; charset=utf-8';
    body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="pf-frame-home" content="${home.origin}">
<title>网页</title><script src="/frame/frame.js"></script></head><body></body></html>\n`;
    headers['content-security-policy'] = `default-src 'none'; script-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${home.origin}`;
  } else if (pathname === '/frame/frame.js') {
    type = 'text/javascript; charset=utf-8';
    body = frameScript;
  } else {
    throw failure(404, 'Not found.');
  }
  return { type, body, headers };
}

// Runs before <body> exists: everything waits for DOMContentLoaded. The messages it posts:
//   {pf:'web-tab', kind:'ready'}                          the frame page runs (the host page's sign the port is reachable)
//   {pf:'web-tab', kind:'page', path, title}              the shown page's address on this origin and its title
//   {pf:'web-tab', kind:'closed', status, title, detail}  the host's own error page instead of the page
//   {pf:'web-tab', kind:'away'}                           the shown page left for another origin
//   {pf:'web-tab', kind:'invalid'}                        `to` names no page this frame shows
//   {pf:'web-tab', kind:'image', src, name}               a clicked picture of a static page, as a data URL, and its name
// and the commands it takes: {pf:'web-tab', command:'back'|'forward'|'reload'}, {pf:'web-tab', command:'go', path} and
// {pf:'web-tab', command:'follow'}, the host page's answer to a picture it does not show.
// `baseOf` keeps in step with the tab's own reading of an address (packages/ui/src/kit/preview-link.ts previewTarget).
const frameScript = `'use strict';
addEventListener('DOMContentLoaded', () => {
  const home = document.querySelector('meta[name="pf-frame-home"]').content;
  const tell = message => parent.postMessage({ pf: 'web-tab', ...message }, home);
  const start = new URL(new URLSearchParams(location.search).get('to') || '', location.origin);
  const baseOf = url => {
    if (url.origin !== location.origin || /%(?:2f|5c)/i.test(url.pathname)) return;
    const port = /^\\/preview\\/[1-9][0-9]{0,4}(?=\\/)/.exec(url.pathname);
    if (port) return port[0];
    const [named, workspace, first] = /^(\\/files\\/[^/]+)\\/([^/]*)/.exec(url.pathname) || [];
    if (!workspace) return;
    if (url.pathname === workspace + '/' || url.pathname === workspace + '/index.html') return workspace;
    return first ? named : undefined;
  };
  const base = baseOf(start);
  if (!base) return tell({ kind: 'invalid' });
  document.documentElement.style.cssText = 'height:100%';
  document.body.style.cssText = 'margin:0;height:100%';
  const frame = document.createElement('iframe');
  frame.title = '网页';
  frame.style.cssText = 'display:block;border:0;width:100%;height:100%';
  let last = '';
  let path = start.pathname + start.search + start.hash;
  const report = () => {
    let message;
    try {
      const view = frame.contentWindow;
      const doc = frame.contentDocument;
      if (!view || !doc || view.location.href === 'about:blank') return;
      const marker = doc.querySelector('meta[name="pf-preview-error"]');
      const text = selector => (doc.querySelector(selector)?.textContent || '').trim().slice(0, 300);
      if (marker) {
        message = { kind: 'closed', status: Number(marker.getAttribute('content')) || 502, title: text('h1'), detail: text('p') };
      } else {
        path = view.location.pathname + view.location.search + view.location.hash;
        message = { kind: 'page', path, title: doc.title.trim().slice(0, 300) };
      }
    } catch {
      message = { kind: 'away' };
    }
    const said = JSON.stringify(message);
    if (said !== last) {
      last = said;
      tell(message);
    }
  };
  // The picture under the pointer that a click zooms: none in a control or a link, none of another origin (unreadable).
  // A link to the picture itself is no link here: the zoom shows what it would open.
  const pictureOf = event => {
    const image = event.target;
    if (image.localName !== 'img' || image.closest('button,label,summary')) return;
    const src = image.currentSrc || image.src;
    const link = image.closest('a[href]');
    if (link && link.href !== src) return;
    return src.startsWith('data:') || src.startsWith(location.origin + '/') ? { image, src, link } : undefined;
  };
  const point = event => {
    const picture = pictureOf(event);
    if (picture && getComputedStyle(picture.image).cursor === (picture.link ? 'pointer' : 'auto')) picture.image.style.cursor = 'zoom-in';
  };
  // What the last clicked picture does when it cannot be read here or shown by the host page: its link opens after all.
  let follow = () => {};
  let following = false;
  const zoom = async event => {
    if (following || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const picture = pictureOf(event);
    if (!picture) return;
    const { image, src, link } = picture;
    if (link) event.preventDefault();
    const open = follow = () => {
      if (!link) return;
      following = true;
      link.click();
      following = false;
    };
    // Line breaks in a base64 address reach it as escapes.
    if (src.startsWith('data:')) return tell({ kind: 'image', src: src.replace(/%(?:0[9AD]|20)|\\s/gi, ''), name: image.alt });
    try {
      const bytes = await (await fetch(src)).blob();
      if (!bytes.type.startsWith('image/')) return open();
      const name = decodeURIComponent(new URL(src).pathname.split('/').pop());
      const reader = new FileReader();
      reader.onload = () => tell({ kind: 'image', src: reader.result, name });
      reader.readAsDataURL(bytes);
    } catch {
      open();
    }
  };
  // A dev server's page keeps its clicks to itself.
  const listen = () => {
    try {
      if (!frame.contentWindow.location.pathname.startsWith('/files/')) return;
      frame.contentDocument.addEventListener('click', zoom);
      // Not mouseover: a picture that appears under a resting pointer has had its own before the load.
      frame.contentDocument.addEventListener('mousemove', point);
    } catch {
      // Another origin's page.
    }
  };
  frame.addEventListener('load', () => { last = ''; report(); listen(); });
  // A single-page app moves without a load event.
  setInterval(report, 1000);
  addEventListener('message', event => {
    if (event.source !== parent || event.origin !== home || event.data?.pf !== 'web-tab') return;
    const { command } = event.data;
    let next;
    if (command === 'go') {
      const target = typeof event.data.path === 'string' ? new URL(event.data.path, location.origin) : undefined;
      if (!target || baseOf(target) !== base) return;
      next = target.pathname + target.search + target.hash;
    }
    if (command === 'follow') return follow();
    try {
      if (command === 'back') frame.contentWindow.history.back();
      else if (command === 'forward') frame.contentWindow.history.forward();
      else if (command === 'reload') frame.contentWindow.location.reload();
      else if (next) frame.contentWindow.location.assign(next);
    } catch {
      // Another origin holds the frame: only a fresh load brings it back.
      if (command === 'reload' || next) frame.src = next || path;
    }
  });
  // The host page gives the focus back to this page: the keys are the shown page's. Within the event itself the move is lost.
  addEventListener('focus', () => setTimeout(() => frame.contentWindow.focus()));
  frame.src = path;
  document.body.append(frame);
  tell({ kind: 'ready' });
});
`;
