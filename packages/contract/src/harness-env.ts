// Which Harness environment variables stay masked: the host leaves their values out of a list and the page masks their
// input. A name is the only clue a value is a secret, so any of these words anywhere in it, in any case, counts.
const secretWords = ['TOKEN', 'KEY', 'SECRET', 'PASSWORD', 'PASSWD', 'CREDENTIAL', 'AUTH'];

export function secretLikeName(name: string): boolean {
  const upper = name.toUpperCase();
  return secretWords.some(word => upper.includes(word));
}
