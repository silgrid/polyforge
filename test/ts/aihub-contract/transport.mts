import { gzipSync } from 'node:zlib';
import { GoRawJSON } from '@polyforge/kernel';
import {
  DEFAULT_KEY,
  ok,
  redirect,
  runContractCases,
  type ContractCase,
  type ContractFixture,
  type TestFn,
} from './harness.mts';

const AUTH_HDR = { authorization: `Bearer ${DEFAULT_KEY}` };

export function registerTransportContract(test: TestFn, getFixture: () => ContractFixture): void {
  test('contract: core HTTP verbs, empty bodies, HEAD, and context signal', async () => {
    const cases: ContractCase[] = [
      {
        name: 'Do GET',
        responses: [ok('{"id":"usr_1"}')],
        call: (c) => c.doRaw('GET', '/api/v1/me', null),
        requests: [{ method: 'GET', uri: '/api/v1/me', headers: { ...AUTH_HDR, 'x-pf-profile': 'p1', 'accept-encoding': 'gzip' }, absentHeaders: ['content-length', 'content-type'] }],
        expect: { kind: 'raw', value: '{"id":"usr_1"}' },
      },
      {
        name: 'Do POST compacts and escapes the body',
        responses: [ok('  {"ok": true}  \n')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{ "b" : "<&>\u2028", "a": [1, 2.5e3, -0.0] }')),
        requests: [{ method: 'POST', uri: '/api/v1/x', body: { b: '<&>\u2028', a: [1, 2500, 0] } }],
        expect: { kind: 'raw', value: '{"ok": true}' },
      },
      {
        name: 'Do POST empty object',
        responses: [ok('{}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{}')),
        requests: [{ method: 'POST', uri: '/api/v1/x', rawBody: '{}', contentType: 'application/json' }],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: 'Do DELETE no body, no out',
        responses: [{ status: 204 }],
        call: (c) => c.do('DELETE', '/api/v1/x', null),
        requests: [{ method: 'DELETE', uri: '/api/v1/x', absentHeaders: ['content-length', 'content-type'] }],
        expect: { kind: 'void' },
      },
      {
        name: 'Do PUT 201 empty body',
        responses: [ok('', 201)],
        call: (c) => c.doRaw('PUT', '/api/v1/x', new GoRawJSON('[1]')),
        requests: [{ method: 'PUT', uri: '/api/v1/x', rawBody: '[1]', contentType: 'application/json' }],
        expect: { kind: 'null' },
      },
      {
        name: 'Do PATCH no body',
        responses: [ok('1')],
        call: (c) => c.doRaw('PATCH', '/api/v1/x', null),
        requests: [{ method: 'PATCH', uri: '/api/v1/x', headers: { 'content-length': '0' }, absentHeaders: ['content-type'] }],
        expect: { kind: 'raw', value: '1' },
      },
      {
        name: 'Do HEAD',
        responses: [ok('', 200)],
        call: (c) => c.do('HEAD', '/api/v1/x', null),
        requests: [{ method: 'HEAD', uri: '/api/v1/x', absentHeaders: ['accept-encoding', 'content-length'] }],
        expect: { kind: 'void' },
      },
      {
        name: 'DoContext',
        responses: [ok('[]')],
        call: (c) => c.doRaw('GET', '/api/v1/ctx', null, { signal: new AbortController().signal }),
        requests: [{ method: 'GET', uri: '/api/v1/ctx' }],
        expect: { kind: 'raw', value: '[]' },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: 2xx JSON validation, invalid UTF-8 preservation, and gzip/deflate decoding', async () => {
    const invalidUtf8 = Buffer.concat([Buffer.from('{"t":"a'), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('b"}')]);
    const big = `{"items":[${'{"goal":"x"},'.repeat(200)}{}]}`;
    const cases: ContractCase[] = [
      { name: '2xx invalid JSON', responses: [ok('not json')], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'decodeError' } },
      { name: '2xx JSON with a byte order mark', responses: [ok('\ufeff{}')], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'decodeError' } },
      { name: '2xx JSON with trailing garbage', responses: [ok('{} x')], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'decodeError' } },
      { name: '2xx null', responses: [ok(' null ')], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'raw', value: 'null' } },
      { name: '2xx string', responses: [ok('"s"')], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'raw', value: '"s"' } },
      { name: '2xx invalid UTF-8 inside a string', responses: [ok(invalidUtf8)], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'raw', value: invalidUtf8 } },
      { name: '2xx gzip', responses: [ok(gzipSync(big), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])], call: (c) => c.doRaw('GET', '/api/v1/big', null), requests: [{ method: 'GET', uri: '/api/v1/big' }], expect: { kind: 'raw', value: big } },
      { name: '2xx GZIP upper case', responses: [ok(gzipSync('{"a":1}'), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'GZIP']])], call: (c) => c.doRaw('GET', '/api/v1/big', null), requests: [{ method: 'GET', uri: '/api/v1/big' }], expect: { kind: 'raw', value: '{"a":1}' } },
      { name: '2xx gzip header on a plain body', responses: [ok('{"a":1}', 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])], call: (c) => c.doRaw('GET', '/api/v1/big', null), requests: [{ method: 'GET', uri: '/api/v1/big' }], expect: { kind: 'transportError' } },
      { name: '2xx deflate is not decoded', responses: [ok('{"a":1}', 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'deflate']])], call: (c) => c.doRaw('GET', '/api/v1/x', null), requests: [{ method: 'GET', uri: '/api/v1/x' }], expect: { kind: 'raw', value: '{"a":1}' } },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: URL path prefix, escaping, raw query, fragment stripping, and control chars', async () => {
    const cases: ContractCase[] = [
      {
        name: 'base URL with a path prefix',
        client: { apiKey: 'k', basePath: '/prefix/', header: {} },
        responses: [ok('{}')],
        call: (c) => c.doRaw('GET', '/api/v1/me', null),
        requests: [{ method: 'GET', uri: '/prefix//api/v1/me', headers: { authorization: 'Bearer k' } }],
        expect: { kind: 'raw', value: '{}' },
      },
      ...(
        [
          ['query kept, fragment dropped', '/api/v1/x?a=b&c=%20d+e#frag', '/api/v1/x?a=b&c=%20d+e'],
          ['bad escape in the query is sent', '/api/v1/x?q=%zz', '/api/v1/x?q=%zz'],
          ['space and quote in the path', '/api/v1/a b/"c"/ü', '/api/v1/a%20b/%22c%22/%C3%BC'],
          ['space and semicolon in the path', '/api/v1/a b;c,d/%3B?q', '/api/v1/a%20b;c,d/;?q'],
          ['reserved characters in the path', '/api/v1/a;b,c/d:e@f/$&+=/%3B%2F%3f', '/api/v1/a;b,c/d:e@f/$&+=/%3B%2F%3f'],
          ['lone question mark', '/api/v1/x?', '/api/v1/x?'],
          ['two question marks', '/api/v1/x??', '/api/v1/x??'],
        ] as Array<[string, string, string]>
      ).map(([name, path, uri]): ContractCase => ({
        name,
        responses: [ok('{}')],
        call: (c) => c.doRaw('GET', path, null),
        requests: [{ method: 'GET', uri }],
        expect: { kind: 'raw', value: '{}' },
      })),
      ...(
        [
          ['bad escape in the path', '/api/v1/x/%zz'],
          ['bad escape in the fragment', '/api/v1/x#%zz'],
          ['control character', '/api/v1/x\x01'],
        ] as Array<[string, string]>
      ).map(([name, path]): ContractCase => ({
        name,
        responses: [],
        call: (c) => c.doRaw('GET', path, null),
        requests: [],
        expect: { kind: 'transportError' },
      })),
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: API key rotation, empty key omission, and repeated custom headers', async () => {
    const cases: ContractCase[] = [
      {
        name: 'no api key',
        client: { apiKey: '', header: {} },
        responses: [ok('{}')],
        call: (c) => c.doRaw('GET', '/api/v1/me', null),
        requests: [{ method: 'GET', uri: '/api/v1/me', absentHeaders: ['authorization'] }],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: 'extra headers, repeated',
        client: { apiKey: 'k', header: { 'x-pf-profile': ['a', 'b'], 'x-custom_name': 'c' } },
        responses: [ok('{}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{}')),
        requests: [{ method: 'POST', uri: '/api/v1/x', rawBody: '{}', contentType: 'application/json', headers: { authorization: 'Bearer k', 'x-pf-profile': ['a', 'b'], 'x-custom_name': 'c' } }],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: 'SetAPIKey swaps the credential',
        responses: [ok('{"id":"usr_1"}')],
        call: (c) => {
          c.setAPIKey('pfk_rotated');
          return c.me();
        },
        requests: [{ method: 'GET', uri: '/api/v1/me', headers: { authorization: 'Bearer pfk_rotated' } }],
        expect: { kind: 'json', value: { id: 'usr_1' } },
      },
      {
        name: 'SetAPIKey to empty drops it',
        responses: [ok('{}')],
        call: (c) => {
          c.setAPIKey('');
          return c.me();
        },
        requests: [{ method: 'GET', uri: '/api/v1/me', absentHeaders: ['authorization'] }],
        expect: { kind: 'json', value: {} },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: redirect method/body rules, 10-hop limit, cross-host auth strip, and 304', async () => {
    const cases: ContractCase[] = [
      {
        name: '302 turns POST into GET',
        responses: [redirect(302, '/next?q=1'), ok('{"hop":2}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'POST', uri: '/api/v1/x', body: { a: 1 }, headers: AUTH_HDR },
          { method: 'GET', uri: '/next?q=1', headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' }, absentHeaders: ['content-type'] },
        ],
        expect: { kind: 'json', value: { hop: 2 } },
      },
      {
        name: '301 GET',
        responses: [redirect(301, '{{origin}}/abs'), ok('{}')],
        call: (c) => c.doRaw('GET', '/api/v1/x', null),
        requests: [
          { method: 'GET', uri: '/api/v1/x', headers: AUTH_HDR },
          { method: 'GET', uri: '/abs', headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: '303 PUT',
        responses: [redirect(303, '/next'), ok('{}')],
        call: (c) => c.doRaw('PUT', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'PUT', uri: '/api/v1/x', body: { a: 1 }, headers: AUTH_HDR },
          { method: 'GET', uri: '/next', headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' }, absentHeaders: ['content-type'] },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: '307 keeps POST and its body',
        responses: [redirect(307, '/next'), ok('{}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'POST', uri: '/api/v1/x', body: { a: 1 }, headers: AUTH_HDR },
          { method: 'POST', uri: '/next', body: { a: 1 }, headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: '308 keeps PATCH and its body',
        responses: [redirect(308, 'next'), ok('{}')],
        call: (c) => c.doRaw('PATCH', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'PATCH', uri: '/api/v1/x', body: { a: 1 }, headers: AUTH_HDR },
          { method: 'PATCH', uri: '/api/v1/next', body: { a: 1 }, headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: '307 then 302 drops the body',
        responses: [redirect(307, '/one'), redirect(302, '/two'), redirect(307, '/three'), ok('{}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'POST', uri: '/api/v1/x', body: { a: 1 }, headers: AUTH_HDR },
          { method: 'POST', uri: '/one', body: { a: 1 }, headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
          { method: 'GET', uri: '/two', headers: { ...AUTH_HDR, referer: '{{origin}}/one' }, absentHeaders: ['content-type'] },
          { method: 'GET', uri: '/three', headers: { ...AUTH_HDR, referer: '{{origin}}/two' }, absentHeaders: ['content-type'] },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: '302 without Location',
        responses: [{ status: 302, headers: [['Content-Type', 'text/plain']], body: 'no location' }],
        call: (c) => c.doRaw('GET', '/api/v1/x', null),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'apiError', code: 'HTTP-302', detail: 'HTTP 302: no location' },
      },
      {
        name: 'ten redirects',
        responses: Array.from({ length: 10 }, () => redirect(302, '/loop')),
        call: (c) => c.doRaw('GET', '/api/v1/x', null),
        requests: [
          { method: 'GET', uri: '/api/v1/x', headers: AUTH_HDR },
          { method: 'GET', uri: '/loop', headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
          ...Array.from({ length: 8 }, () => ({ method: 'GET', uri: '/loop', headers: { ...AUTH_HDR, referer: '{{origin}}/loop' } })),
        ],
        expect: { kind: 'transportError', messageIncludes: 'stopped after 10 redirects' },
      },
      {
        name: 'cross-host redirect strips the credential',
        responses: [redirect(307, '{{origin_alt}}/elsewhere'), ok('{}')],
        call: (c) => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}')),
        requests: [
          { method: 'POST', uri: '/api/v1/x', body: { a: 1 }, headers: { ...AUTH_HDR, host: '{{host}}' } },
          { method: 'POST', uri: '/elsewhere', body: { a: 1 }, headers: { host: '{{host_alt}}', 'x-pf-profile': 'p1', referer: '{{origin}}/api/v1/x' }, absentHeaders: ['authorization'] },
        ],
        expect: { kind: 'raw', value: '{}' },
      },
      {
        name: 'bad Location',
        responses: [redirect(302, '%zz')],
        call: (c) => c.doRaw('GET', '/api/v1/x', null),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'transportError' },
      },
      {
        name: '304 is not followed',
        responses: [{ status: 304, headers: [['Location', '/elsewhere']] }],
        call: (c) => c.doRaw('GET', '/api/v1/x', null),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'apiError', code: 'HTTP-304', detail: 'HTTP 304: ' },
      },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: API error envelopes, non-JSON fallbacks, 200-rune truncation, and typed empty/invalid bodies', async () => {
    const html = `<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center>${'<p>上游服务暂不可用 — upstream unavailable</p>'.repeat(8)}</body></html>`;
    const badPage = Buffer.concat([Buffer.from('é'.repeat(150)), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('ü'.repeat(100))]);
    const badDetail = Buffer.concat([Buffer.from('{"code":"CORE-400","detail":"a'), Buffer.from([0xe2, 0x82]), Buffer.from('b'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('c"}')]);
    const wiReq = [{ method: 'GET', uri: '/api/v1/work-items/wi_1' }];
    const cases: ContractCase[] = [
      { name: 'envelope', responses: [ok('{"code":"CORE-404","detail":"no such work item"}', 404)], call: (c) => c.getWorkItemRaw('wi_404'), requests: [{ method: 'GET', uri: '/api/v1/work-items/wi_404' }], expect: { kind: 'apiError', code: 'CORE-404', detail: 'no such work item' } },
      { name: 'envelope with extra', responses: [ok('{"code":"CORE-409","detail":"stale","extra":{ "current" : {"a": 1} },"other":1}', 409)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'CORE-409', detail: 'stale', extra: { current: { a: 1 } } } },
      { name: 'envelope with array extra', responses: [ok(' {"code":"CORE-400","extra":[1, 2]} ', 400)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'CORE-400', detail: '', extra: [1, 2] } },
      { name: 'proxy HTML page', responses: [{ status: 502, headers: [['Content-Type', 'text/html']], body: html }], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-502', detail: `HTTP 502: ${Array.from(html).slice(0, 200).join('')}` } },
      { name: 'empty 500', responses: [{ status: 500, headers: [['Content-Type', 'text/plain']] }], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-500', detail: 'HTTP 500: ' } },
      { name: 'envelope with an empty code', responses: [ok('{"code":"","detail":"x"}', 403)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-403', detail: 'HTTP 403: {"code":"","detail":"x"}' } },
      { name: 'JSON string error body', responses: [ok('"bad"', 400)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-400', detail: 'HTTP 400: "bad"' } },
      { name: 'code of the wrong type', responses: [ok('{"code":5,"detail":"x"}', 401)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-401', detail: 'HTTP 401: {"code":5,"detail":"x"}' } },
      { name: 'detail of the wrong type', responses: [ok('{"code":"AUTH-401","detail":5}', 401)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-401', detail: 'HTTP 401: {"code":"AUTH-401","detail":5}' } },
      { name: 'null error body', responses: [ok('null', 418)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-418', detail: 'HTTP 418: null' } },
      { name: 'invalid UTF-8 error page', responses: [{ status: 503, headers: [['Content-Type', 'text/plain']], body: badPage }], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-503', detail: `HTTP 503: ${'é'.repeat(150)}\ufffd\ufffd\ufffd${'ü'.repeat(47)}` } },
      { name: 'envelope with invalid UTF-8 in the detail', responses: [ok(badDetail, 400)], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'CORE-400', detail: 'a\ufffd\ufffdb\ufffd\ufffd\ufffdc' } },
      { name: '200 runes exactly', responses: [{ status: 500, headers: [['Content-Type', 'text/plain']], body: 'é'.repeat(200) }], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-500', detail: `HTTP 500: ${'é'.repeat(200)}` } },
      { name: '201 runes', responses: [{ status: 500, headers: [['Content-Type', 'text/plain']], body: 'é'.repeat(201) }], call: (c) => c.getWorkItemRaw('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'HTTP-500', detail: `HTTP 500: ${'é'.repeat(200)}` } },
      { name: 'typed answer of the wrong shape', responses: [ok('{"id":5}')], call: (c) => c.getWorkItem('wi_1'), requests: wiReq, expect: { kind: 'decodeError' } },
      { name: 'typed answer empty', responses: [ok('')], call: (c) => c.getWorkItem('wi_1'), requests: wiReq, expect: { kind: 'deep', value: {} } },
      { name: 'typed refusal', responses: [ok('{"code":"CORE-404","detail":"gone"}', 404)], call: (c) => c.getWorkItem('wi_1'), requests: wiReq, expect: { kind: 'apiError', code: 'CORE-404', detail: 'gone' } },
      { name: '599 status', responses: [{ status: 599, headers: [['Content-Type', 'text/plain']], body: 'x' }], call: (c) => c.me(), requests: [{ method: 'GET', uri: '/api/v1/me' }], expect: { kind: 'apiError', code: 'HTTP-599', detail: 'HTTP 599: x' } },
    ];
    await runContractCases(getFixture(), cases);
  });

  test('contract: forward passthrough for verbs, refusals, gzip, multi Content-Type, redirect, and bad escape', async () => {
    const cases: ContractCase[] = [
      {
        name: 'Forward',
        responses: [ok(' {"id":"wi_1"} ', 201)],
        call: (c) => c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"g"}'), 'application/json; charset=utf-8'),
        requests: [{ method: 'POST', uri: '/api/v1/work-items?x=1', rawBody: '{"goal":"g"}', contentType: 'application/json; charset=utf-8' }],
        expect: { kind: 'forward', status: 201, contentType: 'application/json', body: ' {"id":"wi_1"} ' },
      },
      {
        name: 'Forward GET empty body',
        responses: [ok('{}')],
        call: (c) => c.forward('GET', '/api/v1/me', Buffer.alloc(0), ''),
        requests: [{ method: 'GET', uri: '/api/v1/me', absentHeaders: ['content-type', 'content-length'] }],
        expect: { kind: 'forward', status: 200, contentType: 'application/json', body: '{}' },
      },
      {
        name: 'Forward DELETE nil body',
        responses: [{ status: 204 }],
        call: (c) => c.forward('DELETE', '/api/v1/x', null, ''),
        requests: [{ method: 'DELETE', uri: '/api/v1/x', absentHeaders: ['content-type', 'content-length'] }],
        expect: { kind: 'forward', status: 204, contentType: '', body: Buffer.alloc(0) },
      },
      {
        name: 'Forward passes refusals through',
        responses: [ok('{"code":"CORE-404"}', 404)],
        call: (c) => c.forward('GET', '/api/v1/x', null, ''),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'forward', status: 404, contentType: 'application/json', body: '{"code":"CORE-404"}' },
      },
      {
        name: 'Forward passes 5xx through',
        responses: [{ status: 502, headers: [['Content-Type', 'text/plain; charset=utf-8']], body: 'upstream down' }],
        call: (c) => c.forward('GET', '/api/v1/x', null, ''),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'forward', status: 502, contentType: 'text/plain; charset=utf-8', body: 'upstream down' },
      },
      {
        name: 'Forward gzip answer',
        responses: [ok(gzipSync('{"a":1}'), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])],
        call: (c) => c.forward('GET', '/api/v1/x', null, ''),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'forward', status: 200, contentType: 'application/json', body: '{"a":1}' },
      },
      {
        name: 'Forward two content types',
        responses: [{ status: 200, headers: [['Content-Type', 'text/plain'], ['Content-Type', 'text/html']], body: 'x' }],
        call: (c) => c.forward('GET', '/api/v1/x', null, ''),
        requests: [{ method: 'GET', uri: '/api/v1/x' }],
        expect: { kind: 'forward', status: 200, contentType: 'text/plain', body: 'x' },
      },
      {
        name: 'Forward redirect',
        responses: [redirect(307, '/next'), ok('{}')],
        call: (c) => c.forward('POST', '/api/v1/x', Buffer.from('raw'), 'text/plain'),
        requests: [
          { method: 'POST', uri: '/api/v1/x', rawBody: 'raw', contentType: 'text/plain', headers: AUTH_HDR },
          { method: 'POST', uri: '/next', rawBody: 'raw', contentType: 'text/plain', headers: { ...AUTH_HDR, referer: '{{origin}}/api/v1/x' } },
        ],
        expect: { kind: 'forward', status: 200, contentType: 'application/json', body: '{}' },
      },
      {
        name: 'Forward bad escape',
        responses: [],
        call: (c) => c.forward('GET', '/api/v1/%zz', null, ''),
        requests: [],
        expect: { kind: 'transportError' },
      },
    ];
    await runContractCases(getFixture(), cases);
  });
}
