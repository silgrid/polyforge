// The brand's version line (App.tsx): the host's Bundle version, and an amber 「↑」 after it when a newer Mac app is known
// (update-watch.ts). The full version is in the button's description and the popover.
import type { UpdateNews } from './update-watch.ts';

export function BrandVersion({ installed, news }: { installed: string; news: UpdateNews }) {
  return <small className="shell-brand-version">{installed}
    {news.app && <span className="shell-brand-news"> ↑</span>}
  </small>;
}

/** The brand button's accessible description: what the mark says. */
export function newsDescription(news: UpdateNews) {
  return news.app ? `Polyforge 应用 ${news.app} 可以安装了` : undefined;
}
