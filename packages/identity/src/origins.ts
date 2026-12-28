// A native station answers on its own loopback address beside PF_STATION_ORIGIN. A request's Host names its origin
// exactly, and every later Origin check compares with that one, so a page of one origin never writes to the other.
// Each host origin may have a preview origin: its scheme and host name on another port, serving only dev servers' pages
// and the 网页 tab's frame page. Such a page is of another origin than the host page, so it reaches neither its window
// (the Mac app's bridges) nor a same-origin login to /api.

/** `previewOf`: the Host named a preview origin, and this is the host origin it belongs to (its login, its page). */
export type MatchedOrigin = { origin: URL; previewOf?: URL };

export type Origins = ReturnType<typeof createOrigins>;

export function createOrigins(primary: URL, { preview, native }: { preview?: URL; native?: { local: URL; localPreview: URL } } = {}) {
  return {
    /** Undefined when it has none. */
    previewOf(home: URL): URL | undefined {
      if (home.origin === primary.origin) return preview;
      if (native && home.origin === native.local.origin) return native.localPreview;
    },

    /** Exactly one Host header, exactly matched; undefined (403) for any other. */
    match({ headersDistinct }: { headersDistinct: { host?: readonly string[] } }): MatchedOrigin | undefined {
      // The TLS proxy must preserve Host. Forwarding headers never establish trust.
      const hosts = headersDistinct.host;
      if (hosts?.length !== 1) return;
      const host = hosts[0].toLowerCase();
      if (host === primary.host) return { origin: primary };
      if (preview && host === preview.host) return { origin: preview, previewOf: primary };
      if (native && host === native.local.host) return { origin: native.local };
      if (native && host === native.localPreview.host) return { origin: native.localPreview, previewOf: native.local };
    },
  };
}
