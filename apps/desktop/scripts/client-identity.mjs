/**
 * The local dev client's own application identity: its own appId, productName and Electron app name/userData
 * directory ("Polyforge Dev"), so it sits beside the rc and stable client. Channel packages keep package.json's
 * build.appId and build.productName.
 */
export const DEV_APP_ID = 'dev.polyforge.client.dev';
export const DEV_PRODUCT_NAME = 'Polyforge Dev';

/** tools/dev-build.sh client hands PF_CLIENT_DEV=1 to the packaging scripts. */
export const isDevClient = env => env.PF_CLIENT_DEV === '1';

/**
 * The electron-builder CLI overrides for a packaging run: none for a channel package; the dev appId, productName
 * and Electron's app name (its top-level productName, which also derives the default userData directory) for a dev
 * client.
 */
export function identityArgs(dev) {
  if (!dev) return [];
  return [
    `--config.appId=${DEV_APP_ID}`,
    `--config.productName=${DEV_PRODUCT_NAME}`,
    `--config.extraMetadata.productName=${DEV_PRODUCT_NAME}`,
  ];
}

/** The appId and productName of this packaging run; build is package.json's build object. */
export function identityFor(dev, build) {
  return dev ? { appId: DEV_APP_ID, productName: DEV_PRODUCT_NAME } : { appId: build.appId, productName: build.productName };
}
