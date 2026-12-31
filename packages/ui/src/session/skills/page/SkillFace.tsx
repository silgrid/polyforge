export const SkillFace = ({ name, own }: { name: string; own?: boolean }) =>
  <span className="agents-face" data-face={[...name][0]} data-own={own || undefined} aria-hidden="true" />;
