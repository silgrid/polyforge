export function clientUpdateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
      typeof value.feedUrl !== 'string' || !value.feedUrl || value.feedUrl.length > 2048 || /[\s\\]/u.test(value.feedUrl)) {
    throw new Error('Expected a Mac client update feed URL.');
  }
  const url = new URL(value.feedUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith('/releases.json')) {
    throw new Error('The Mac client update feed must be an HTTPS releases.json URL.');
  }
  return { feedUrl: url.href };
}
