/** Must agree with api.MessageImages* in internal/common/api/messaging.go. */
export const messageImageLimits = { count: 4, bytes: 2 * 1024 * 1024, totalBytes: 4 * 1024 * 1024 } as const;
export const messageImageTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
