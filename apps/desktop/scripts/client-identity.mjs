/** The dev client's own appId, name and userData directory, so it sits beside the rc and stable client. */
export const DEV_APP_ID = 'dev.polyforge.client.dev';
export const DEV_PRODUCT_NAME = 'Polyforge Dev';

/** Set by `tools/dev-build.sh client`. */
export const isDevClient = env => env.PF_CLIENT_DEV === '1';

/** Also takes the published bridge release rc.3.1. */
export const APP_RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:rc|dev|gmi)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?)?$/;
/** X.Y.Z-dev.YYYYMMDD.N */
export const DEV_APP_RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.\d{8}\.[1-9]\d*$/;

/** PF_APP_RELEASE; undefined is allowed only for a channel package. */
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

/** electron-builder overrides; its top-level productName also derives the default userData directory. */
export function identityArgs(dev) {
  if (!dev) return [];
  return [
    `--config.appId=${DEV_APP_ID}`,
    `--config.productName=${DEV_PRODUCT_NAME}`,
    `--config.extraMetadata.productName=${DEV_PRODUCT_NAME}`,
  ];
}

export function identityFor(dev, build) {
  return dev ? { appId: DEV_APP_ID, productName: DEV_PRODUCT_NAME } : { appId: build.appId, productName: build.productName };
}
