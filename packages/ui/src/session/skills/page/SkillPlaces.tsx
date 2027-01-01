import { Fragment } from 'react';
import type { Skill } from '@polyforge/contract';

const readers = [
  { directory: '/.claude/skills/', harnesses: 'Claude Code' },
  { directory: '/.pi/agent/skills/', harnesses: 'Pi' },
  { directory: '/.agents/skills/', harnesses: 'Codex、Antigravity' },
];
const readersOf = (places: readonly string[]) =>
  readers.filter(({ directory }) => places.some(place => place.includes(directory))).map(({ harnesses }) => harnesses).join('、');

export function SkillPlaces({ skill: { fixed, places, unlinked = [] } }: { skill: Skill }) {
  return <>
    {places && <p className="skills-note">
      {readersOf(places)} 正在使用你手动放置的版本（{places.map((place, at) => <Fragment key={place}>{at > 0 && '、'}<code>{place}</code></Fragment>)}）
      {!fixed && '，此处的修改不会同步过去'}。移走该目录并重启主机后，将使用这里的版本。
    </p>}
    {unlinked.map(({ place, why }) => <p key={place} className="skills-note" role="alert">
      {readersOf([place])} 尚未同步当前版本（<code>{place}</code>）：{why}。将在下次保存或主机启动时重试。
    </p>)}
  </>;
}
