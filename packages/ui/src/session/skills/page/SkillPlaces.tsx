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
      {readersOf(places)} 用的是你自己放的那份（{places.map((place, at) => <Fragment key={place}>{at > 0 && '、'}<code>{place}</code></Fragment>)}）
      {!fixed && '，这里改的到不了它'}。移走那个目录，重启主机，就用这里的。
    </p>}
    {unlinked.map(({ place, why }) => <p key={place} className="skills-note" role="alert">
      {readersOf([place])} 还没用上当前版本（<code>{place}</code>）：{why}。下次保存或主机启动时再试。
    </p>)}
  </>;
}
