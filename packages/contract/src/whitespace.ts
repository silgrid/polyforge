// Go's unicode.IsSpace: U+0085 is a space and U+FEFF is not, unlike String.prototype.trim.
const goSpace = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
export const trimSpace = (s: string) => s.replace(goSpace, '');
