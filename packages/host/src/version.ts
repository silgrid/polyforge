declare const __PF_VERSION__: string | undefined;
declare const __PF_COMMIT__: string | undefined;

/** The build version string ("dev" when not stamped). */
export const version: string = typeof __PF_VERSION__ === 'string' && __PF_VERSION__ !== '' ? __PF_VERSION__ : 'dev';
/** The source commit of a development-channel build ("" on a release build). */
export const commit: string = typeof __PF_COMMIT__ === 'string' ? __PF_COMMIT__ : '';
