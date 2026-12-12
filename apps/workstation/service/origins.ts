import type { IncomingMessage } from 'node:http';

// The origins this station answers on. `primary` is PF_STATION_ORIGIN (on a native host the ts.net name `tailscale
// serve` publishes, or the loopback address); a native station also answers its own loopback address. A request's Host
// names its origin exactly (`match`), and every later Origin check compares with that one, so a page of one origin
// never writes to the other.
//
// Each host origin may have a preview origin: its scheme and host name on another port, where the station
// serves dev servers' pages (/preview/) and the 网页 tab's frame page only (station.ts). A dev page there is of another
// origin than the host page, so it reaches neither the page's window (the Mac app's bridges) nor a same-origin login to
// /api. The primary's is PF_STATION_PREVIEW_ORIGIN; the native loopback address's is the next port.

/**
 * The origin one request's Host named. `previewOf`: the Host named a preview origin, and this is the host origin it
 * belongs to (its login, its page).
 */
export type MatchedOrigin = { origin: URL; previewOf?: URL };

export type Origins = ReturnType<typeof createOrigins>;

export function createOrigins(primary: URL, { preview, native }: { preview?: URL; native?: { local: URL; localPreview: URL } } = {}) {
  return {
    /** The preview origin of host origin `home`; undefined when it has none. */
    previewOf(home: URL): URL | undefined {
      if (home.origin === primary.origin) return preview;
      if (native && home.origin === native.local.origin) return native.localPreview;
    },

    /** The origin whose host the request's one Host header names exactly; undefined for any other (403). */
    match(req: IncomingMessage): MatchedOrigin | undefined {
      // The TLS proxy must preserve Host. Forwarding headers never establish trust.
      const hosts = req.headersDistinct.host;
      if (hosts?.length !== 1) return;
      const host = hosts[0].toLowerCase();
      if (host === primary.host) return { origin: primary };
      if (preview && host === preview.host) return { origin: preview, previewOf: primary };
      if (native && host === native.local.host) return { origin: native.local };
      if (native && host === native.localPreview.host) return { origin: native.localPreview, previewOf: native.local };
    },
  };
}
