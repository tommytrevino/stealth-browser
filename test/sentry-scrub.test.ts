import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as Sentry from '@sentry/node';
import { scrubEvent, scrubText, scrubValue, secretValues } from '../src/sentry-scrub.js';

describe('Sentry scrubbing', () => {
  test('filters proxy credentials, bearer tokens, and named secrets', () => {
    const extras = ['super-secret-token', 'proxy-user', 'proxy-pass'];
    assert.equal(
      scrubText('proxy http://proxy-user:proxy-pass@host:1 token super-secret-token', extras),
      'proxy http://[Filtered]:[Filtered]@host:1 token [Filtered]'
    );
    assert.equal(scrubText('Authorization Bearer abc.def-ghi', extras), 'Authorization Bearer [Filtered]');
    assert.deepEqual(scrubValue({ authorization: 'Bearer abc', url: 'https://www.zillow.com/x' }, extras), {
      authorization: '[Filtered]',
      url: 'https://www.zillow.com/x',
    });
  });

  test('scrubEvent walks exception values, stack-frame vars, and breadcrumbs', () => {
    const extras = ['bd-token-value', 'ws-token-value', 'proxy-user', 'proxy-pass'];
    const event = scrubEvent(
      {
        exception: { values: [{ value: 'failed via http://proxy-user:proxy-pass@proxy:1 bd-token-value' }] },
        breadcrumbs: [{ message: 'ws-token-value' }],
        extra: { frame: { vars: { proxy: 'http://proxy-user:proxy-pass@proxy:1' } } },
      },
      extras
    );
    const dumped = JSON.stringify(event);
    assert.equal(dumped.includes('proxy-user'), false);
    assert.equal(dumped.includes('proxy-pass'), false);
    assert.equal(dumped.includes('bd-token-value'), false);
    assert.equal(dumped.includes('ws-token-value'), false);
  });

  test('scrubs both encoded and decoded proxy credential forms', () => {
    process.env.PROXY_URL = 'http://proxy-user:p%40ssword@proxy.example:8080';
    const extras = secretValues();
    assert.ok(extras.includes('p%40ssword'));
    assert.ok(extras.includes('p@ssword'));
    assert.equal(scrubText('login p%40ssword', extras), 'login [Filtered]');
    assert.equal(scrubText('login p@ssword', extras), 'login [Filtered]');
    delete process.env.PROXY_URL;
  });

  test('lane and session usernames derived from PROXY_URL are scrubbed', () => {
    process.env.PROXY_URL = 'http://acctname-us-rotate:pw1234@p.webshare.io:80';
    const extras = secretValues();
    assert.equal(scrubText('lanes: acctname-us-1, acctname-us-2', extras).includes('acctname'), false);
    assert.equal(scrubText('user acctname-us-session-x1y2', extras).includes('acctname'), false);
    process.env.PROXY_URL = 'http://user-rotate:pw1234@p.webshare.io:80';
    assert.equal(scrubText('user agent', secretValues()), 'user agent', 'a short stem is not filtered');
    delete process.env.PROXY_URL;
  });

  test('captureException does not send proxy credentials or API tokens', async () => {
    const proxy = 'http://proxy-user:proxy-pass@proxy.example:8080';
    const brightData = 'bd-secret-token-value';
    const webshare = 'ws-secret-token-value';
    process.env.PROXY_URL = proxy;
    process.env.BRIGHTDATA_API_KEY = brightData;
    process.env.WEBSHARE_API_KEY = webshare;

    const captured: unknown[] = [];
    Sentry.init({
      dsn: 'https://public@127.0.0.1/1',
      defaultIntegrations: false,
      beforeSend(event) {
        const scrubbed = scrubEvent(event);
        captured.push(scrubbed);
        return scrubbed;
      },
      transport: () => ({
        send: async () => ({ statusCode: 200 }),
        flush: async () => true,
      }),
    });

    Sentry.captureException(
      new Error(`scrape failed through ${proxy} bright=${brightData} webshare=${webshare}`)
    );
    await Sentry.flush(2000);

    assert.ok(captured.length >= 1, 'captureException produced an event');
    const dumped = JSON.stringify(captured);
    assert.equal(dumped.includes('proxy-user'), false);
    assert.equal(dumped.includes('proxy-pass'), false);
    assert.equal(dumped.includes(brightData), false);
    assert.equal(dumped.includes(webshare), false);
    assert.equal(dumped.includes(proxy), false);

    delete process.env.PROXY_URL;
    delete process.env.BRIGHTDATA_API_KEY;
    delete process.env.WEBSHARE_API_KEY;
    await Sentry.close(2000);
  });
});
