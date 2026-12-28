const secretWords = ['TOKEN', 'KEY', 'SECRET', 'PASSWORD', 'PASSWD', 'CREDENTIAL', 'AUTH'];

export function secretLikeName(name: string): boolean {
  const upper = name.toUpperCase();
  return secretWords.some(word => upper.includes(word));
}
