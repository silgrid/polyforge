import type { LibraryTag } from './library.ts';

export function LibraryTags({ tags }: { tags: readonly LibraryTag[] }) {
  return <>
    {tags.map(tag => <span key={tag.label} className="pf-tag" data-tone={tag.tone}>{tag.label}</span>)}
  </>;
}
