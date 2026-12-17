/**
 * The local dev client's own application identity: its own appId, productName and Electron app name/userData
 * directory ("Polyforge Dev"), so it sits beside the rc and stable client. Channel packages keep package.json's
 * build.appId and build.productName.
 */
export const DEV_APP_ID = 'dev.polyforge.client.dev';
export const DEV_PRODUCT_NAME = 'Polyforge Dev';

/** tools/dev-build.sh client hands PF_CLIENT_DEV=1 to the packaging scripts. */
export const isDevClient = env => env.PF_CLIENT_DEV === '1';

/** A packaged app release: X.Y.Z or a numeric rc/dev/gmi preview (including the bridge rc.3.1). */
export const APP_RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:rc|dev|gmi)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?)?$/;
/** A development client release: X.Y.Z-dev.YYYYMMDD.N. */
export const DEV_APP_RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.\d{8}\.[1-9]\d*$/;

/** Validates PF_APP_RELEASE for a development or channel package; undefined is allowed only for a channel package. */
export function validateAppRelease(value, dev) {
  if (dev) {
    if (typeof value !== 'string' || !DEV_APP_RELEASE_VERSION.test(value)) {
      throw new Error('PF_APP_RELEASE must be a development version such as 0.3.0-dev.20261217.1.');
    }
    return value;
  }
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !APP_RELEASE_VERSION.test(value)) {
    throw new Error('PF_APP_RELEASE must be a release version such as 0.3.0-rc.5.');
  }
  return value;
}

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
