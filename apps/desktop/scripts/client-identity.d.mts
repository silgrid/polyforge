/** The local dev client's application identity (client-identity.mjs). */
export const DEV_APP_ID: string;
export const DEV_PRODUCT_NAME: string;
export function isDevClient(env: Record<string, string | undefined>): boolean;
export function identityArgs(dev: boolean): string[];
export function identityFor(dev: boolean, build: { appId: string; productName: string }): { appId: string; productName: string };
