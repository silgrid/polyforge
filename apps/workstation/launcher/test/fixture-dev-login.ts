import { devChannelEligible } from '../../service/dev-channel-eligibility.ts';
import { verifyPinnedLogin } from '../../../../packages/pf-station/src/engine/dev-channel-login.ts';

const official = 'https://official.example.invalid:443';

export function verify(mode: string | undefined) {
  const baseURL = mode === 'other' ? 'https://elsewhere.example.invalid:443' : official;
  const connection = { baseURL, apiKey: 'synthetic-login' };
  return devChannelEligible({ official, readRegistry: async () => ({ profiles: mode ? [{ profile: 'renamed', server: baseURL }] : [] }),
    verifyWhoami: ({ signal }) => verifyPinnedLogin(official, () => connection, signal, {
      async send(exchange) {
        if (exchange.scheme !== 'https' || exchange.hostname !== 'official.example.invalid' || exchange.port !== '443' ||
            exchange.method !== 'GET' || exchange.requestURI !== '/api/v1/me' || !exchange.headers.includes('Bearer synthetic-login')) {
          throw new Error('unexpected identity exchange');
        }
        return { status: mode === 'official' ? 200 : 401, headers: {},
          body: Buffer.from(JSON.stringify({ id: 'usr_fixture', display_name: 'Fixture', user_type: 'human', role: 'writer' })) };
      },
    }),
  });
}
