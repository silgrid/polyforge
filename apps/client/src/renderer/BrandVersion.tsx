// The brand's version line (App.tsx): the host's Bundle version, and when a newer release is known (update-watch.ts) an
// amber 「· B ↑」 after it, as the design's client-version (owner 12-06, polyforge#313; the design files were not at hand,
// so this follows the plan's account of them: the current version, then the new one and an arrow in amber). B is the
// Bundle's newer release, without the base version both share (0.3.0-dev.31 · dev.32 ↑); a newer Mac app alone marks
// 「↑」. Where the rail is too narrow for 「A · B ↑」 the line keeps 「A ↑」, measured against the brand's width, so a rail
// resized wider brings B back. The full versions are in the button's description and the popover.
import { useLayoutEffect, useRef, useState } from 'react';
import type { UpdateNews } from './update-watch.ts';

let canvas: HTMLCanvasElement | undefined;
/** The width `text` takes in `element`'s font. */
function textWidth(element: Element, text: string) {
  const context = (canvas ??= document.createElement('canvas')).getContext('2d');
  if (!context) return 0;
  context.font = getComputedStyle(element).font;
  return context.measureText(text).width;
}

/** `latest` as the line shows it after `installed`: its pre-release part alone when both share their base version. */
export function shortVersion(installed: string, latest: string) {
  const [base, pre] = [latest.indexOf('-'), installed.indexOf('-')];
  return base > 0 && pre > 0 && latest.slice(0, base) === installed.slice(0, pre) ? latest.slice(base + 1) : latest;
}

export function BrandVersion({ installed, news }: { installed: string; news: UpdateNews }) {
  const line = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  const newer = news.bundle ? ` · ${shortVersion(installed, news.bundle)}` : '';
  const marked = Boolean(news.bundle || news.app);
  useLayoutEffect(() => {
    const element = line.current;
    const brand = element?.closest<HTMLElement>('.shell-brand');
    if (!element || !brand || !newer) {
      setNarrow(false);
      return;
    }
    const fit = () => {
      const room = brand.getBoundingClientRect().right - parseFloat(getComputedStyle(brand).paddingInlineEnd || '0') -
        element.getBoundingClientRect().left;
      setNarrow(textWidth(element, `${installed}${newer} ↑`) > room + .5);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(brand);
    void document.fonts?.ready.then(fit);
    return () => observer.disconnect();
  }, [installed, newer]);
  return <small ref={line} className="shell-brand-version">{installed}
    {marked && <span className="shell-brand-news">{newer && !narrow && <span className="shell-brand-news-version">{newer}</span>} ↑</span>}
  </small>;
}

/** The brand button's accessible description: what the mark says. */
export function newsDescription(news: UpdateNews) {
  return [
    news.bundle && (news.bundleBlocked ? `有新版本 ${news.bundle}` : `可更新到 ${news.bundle}`),
    news.app && `Polyforge 应用 ${news.app} 可以安装了`,
  ].filter(Boolean).join('；') || undefined;
}
