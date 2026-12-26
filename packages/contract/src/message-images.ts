/** The images one chat message takes (Go api.MessageImages*, internal/common/api/messaging.go): how many, each one's bytes, all together. */
export const messageImageLimits = { count: 4, bytes: 2 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 } as const;
/** The formats AIHub takes, read off the first bytes. */
export const messageImageTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
