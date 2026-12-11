import type { IncomingMessage } from 'node:http';

// The origins this station answers on (polyforge#286, 对外访问). `primary` is PF_STATION_ORIGIN: the local page, the
// Bundle runtime's readiness and upgrade lease and the compose healthcheck use it. `remote` is the tailnet name that
// `tailscale serve` publishes the ingress under; the 对外访问 module sets it while that is connected and clears it
// otherwise. A request's Host names its origin exactly (`match`), and every later Origin check compares with that
// one, so a page of one origin never writes to the other.
//
// Each host origin may have a preview origin: its scheme and host name on another port, where the station
// serves dev servers' pages (/preview/) and the 网页 tab's frame page only (station.ts). A dev page there is of another
// origin than the host page, so it reaches neither the page's window (the Mac app's bridges) nor a same-origin login to
// /api. The primary's is PF_STATION_PREVIEW_ORIGIN; the remote one's is the tailnet name on remotePreviewPort, which
// the 对外访问 module serves beside 443 (host-remote.ts).

/** The remote origin while 对外访问 is connected. */
export type RemoteOrigin = {
  /** `https://<the node's MagicDNS name>`, from `origins.remoteOrigin(dnsName)`: an FQDN without port, never an IP. */
  origin: URL;
  /** The host's own Tailscale login: only requests whose `Tailscale-User-Login` equals it pass (owner decision D2). */
  login?: string;
  /** The owner widened 对外访问 to every tailnet member: `Tailscale-User-Login` is not checked. */
  allowAllMembers?: boolean;
};

/**
 * The origin one request's Host named; `remote` is the remote origin as it was at that moment. `previewOf`: the Host
 * named a preview origin, and this is the host origin it belongs to (its login, its page).
 */
export type MatchedOrigin = { origin: URL; remote?: RemoteOrigin; previewOf?: URL };

/** The tailnet name's preview port: `tailscale serve` takes HTTPS on 443, 8443 and 10000 only; 8080 for the http e2e. */
export const remotePreviewPort = (remoteHttp: boolean) => remoteHttp ? 8080 : 8443;

export type Origins = ReturnType<typeof createOrigins>;

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const fqdn = new RegExp(`^(?=.{1,253}$)(?:${label}\\.)+${label}$`);

export const remoteRefused = '对外访问只放行此主机登录的 Tailscale 账号。请用该账号的设备打开，或在主机的「设置 → 主机 → 对外访问」中放宽为 tailnet 所有成员。';

/**
 * `primary` is PF_STATION_ORIGIN (the same URL object, read live). `remoteHttp` is the Headscale e2e's
 * PF_STATION_TAILSCALE_SERVE=http (config.ts): the remote origin is then `http://<name>`, else always `https://<name>`.
 *
 * The 对外访问 module's API:
 * - `origins.remoteOrigin(dnsName)` builds the remote URL from `Self.DNSName` (one trailing dot dropped);
 * - `origins.setRemote({ origin, login, allowAllMembers })` once serve is up, `origins.setRemote(undefined)` once not;
 * - `origins.remote` reads the current value.
 * Both throw a TypeError on a value outside these rules: an FQDN (no short name, no IP), no port, path or credentials,
 * not the primary's host, a login of 1–512 printable characters.
 */
export function createOrigins(primary: URL, { remoteHttp = false, preview, native }: {
  remoteHttp?: boolean; preview?: URL; native?: { local: URL; localPreview: URL };
} = {}) {
  const scheme = remoteHttp ? 'http:' : 'https:';
  let remote: RemoteOrigin | undefined;
  /** The remote origin's preview origin, made with it. */
  let remotePreview: URL | undefined;

  function checked(origin: URL): URL {
    if (!(origin instanceof URL) || origin.protocol !== scheme || origin.port || origin.username || origin.password ||
        origin.pathname !== '/' || origin.search || origin.hash || !fqdn.test(origin.hostname) ||
        /^\d+$/.test(origin.hostname.slice(origin.hostname.lastIndexOf('.') + 1)) || origin.host === primary.host) {
      throw new TypeError(`The remote origin must be ${scheme}//<FQDN> without port, path or credentials.`);
    }
    return new URL(origin.origin);
  }

  return {
    get primary(): URL { return primary; },
    get remote(): RemoteOrigin | undefined { return remote; },

    remoteOrigin(dnsName: string): URL {
      let url: URL;
      try { url = new URL(`${scheme}//${dnsName.endsWith('.') ? dnsName.slice(0, -1) : dnsName}`); }
      catch { throw new TypeError('The remote origin must be an FQDN.'); }
      return checked(url);
    },

    setRemote(value: RemoteOrigin | undefined): void {
      if (value === undefined) {
        remote = undefined;
        remotePreview = undefined;
        return;
      }
      const { origin, login, allowAllMembers } = value;
      if (login !== undefined && (typeof login !== 'string' || !login || login.length > 512 || /[\x00-\x1f\x7f]/.test(login))) {
        throw new TypeError('The Tailscale login must be 1–512 printable characters.');
      }
      if (allowAllMembers !== undefined && typeof allowAllMembers !== 'boolean') throw new TypeError('allowAllMembers must be a boolean.');
      remote = Object.freeze({ origin: checked(origin), ...(login !== undefined && { login }), ...(allowAllMembers && { allowAllMembers }) });
      remotePreview = new URL(`${remote.origin.protocol}//${remote.origin.hostname}:${remotePreviewPort(remoteHttp)}`);
    },

    /** The preview origin of host origin `home` (the primary or the current remote one); undefined when it has none. */
    previewOf(home: URL): URL | undefined {
      if (home.origin === primary.origin) return preview;
      if (native && home.origin === native.local.origin) return native.localPreview;
      if (remote && home.origin === remote.origin.origin) return remotePreview;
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
      const current = remote;
      const currentPreview = remotePreview;
      if (current && host === current.origin.host) return { origin: current.origin, remote: current };
      if (current && currentPreview && host === currentPreview.host) return { origin: currentPreview, remote: current, previewOf: current.origin };
    },
  };
}

/**
 * Owner decision D2, before any login: on the remote origin only the host's own Tailscale login passes, unless the
 * owner widened it to every tailnet member. `tailscale serve` sets `Tailscale-User-Login` and drops a forged one; the
 * value is compared verbatim, and a remote origin without a login refuses everyone. The primary origin never reads it.
 */
export function remoteRefusal(req: IncomingMessage, matched: MatchedOrigin): string | undefined {
  const { remote } = matched;
  if (!remote || remote.allowAllMembers) return;
  const logins = req.headersDistinct['tailscale-user-login'];
  if (remote.login !== undefined && logins?.length === 1 && logins[0] === remote.login) return;
  return remoteRefused;
}
