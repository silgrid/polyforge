// station/src.ts of a dev.29+ Bundle (polyforge#286, boot/CONTRACT.md 附录 D1): the station runs from station.mjs.
// This file only keeps the release layout a stage 1 up to dev.28 checks before it installs a download
// (launcher/release.mjs verifyLayout: a non-empty station/src.ts), so a dev.28 host can stage a dev.29 Bundle.
// Transition code: delete it (and package.mjs's stationPlaceholder) once no host runs a stage 1 older than dev.29.
export {};
