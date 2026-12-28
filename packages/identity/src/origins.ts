export type MatchedOrigin = { origin: URL; previewOf?: URL };

export type Origins = ReturnType<typeof createOrigins>;

export function createOrigins(primary: URL, { preview, native }: { preview?: URL; native?: { local: URL; localPreview: URL } } = {}) {
  return {
    previewOf(home: URL): URL | undefined {
      if (home.origin === primary.origin) return preview;
      if (native && home.origin === native.local.origin) return native.localPreview;
    },

    match({ headersDistinct }: { headersDistinct: { host?: readonly string[] } }): MatchedOrigin | undefined {
      // The TLS proxy must preserve Host; forwarding headers never establish trust.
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
