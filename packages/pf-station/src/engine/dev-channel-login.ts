import { AihubClient, httpTransport, type HubTransport } from '@polyforge/pf-core/aihub';
import { api, decode } from '@polyforge/pf-core/contract';

export const officialDevChannelHub = 'https://aihub.polyforge.silgrid.ai:443';

/**
 * One server address, spelled with or without its scheme's default port (a Cell keeps the URL as configured). Any other
 * difference — path, trailing slash after a path, query, fragment, whitespace the URL parser would trim — is another address.
 */
export function sameHub(a: string, b: string): boolean {
  if (/[\s\x00-\x1f\x7f?#]/.test(a + b)) return false;
  try { return new URL(a).href === new URL(b).href; } catch { return false; }
}

type EffectiveLogin = Readonly<Pick<AihubClient, 'baseURL' | 'apiKey'>>;

// Keep the effective credential inside the engine. The ordinary AIHub client allows redirects;
// this probe's carrier admits only one exchange and never gives that policy a redirect to follow.
export async function verifyPinnedLogin(pin: string, current: () => EffectiveLogin | undefined, signal: AbortSignal,
  carrier: HubTransport = httpTransport): Promise<boolean> {
  try {
    if (signal.aborted) return false;
    const hub = current();
    if (!hub || !sameHub(hub.baseURL, pin)) return false;
    const address = new URL(pin);
    if (address.protocol !== 'https:' || pin !== `https://${address.hostname}:${address.port || '443'}`) return false;
    const key = hub.apiKey;
    if (key === '') return false;
    let sent = false;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const client = new AihubClient(pin, key, { transport: {
      async send(exchange) {
        deadline.throwIfAborted();
        if (sent || exchange.scheme !== 'https' || exchange.hostname !== address.hostname ||
            exchange.port !== (address.port || '443') || exchange.method !== 'GET' || exchange.requestURI !== '/api/v1/me' || exchange.body !== null) {
          throw new Error('not the pinned identity exchange');
        }
        sent = true;
        const answer = await carrier.send({ ...exchange, signal: AbortSignal.any([exchange.signal, deadline]) });
        if (answer.status !== 200) throw new Error('identity not confirmed');
        return answer;
      },
    } });
    const body = await client.me();
    if (body === null || deadline.aborted || current() !== hub || !sameHub(hub.baseURL, pin) || hub.apiKey !== key) return false;
    const me = decode(api.Me, body.toString('utf8'));
    return Boolean(me?.id?.trim());
  } catch { return false; }
}
