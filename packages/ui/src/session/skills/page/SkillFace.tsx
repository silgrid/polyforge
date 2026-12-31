export const SkillFace = ({ name }: { name: string }) =>
  <span className="agents-face" data-face={[...name][0]} aria-hidden="true" />;
