// Sentry must never add headers to the requests the scraper sends: a stealth GET carrying sentry-trace or baggage (with
// the DSN's public key) is easy for a firewall to flag. Its own file, because it turns Sentry on for the process
// (node --test runs each file in its own process).
//
// Run: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

test('with SENTRY_DSN set, requests the scraper sends carry no Sentry headers', async () => {
  process.env.SENTRY_DSN = 'http://publickey@127.0.0.1:9/1';
  const { sentryEnabled, Sentry } = await import('../src/instrument.js');
  assert.equal(sentryEnabled, true);
  const { request } = await import('playwright-core');

  const server = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    // The fast GET and /fetch use Playwright's request API; Bright Data and Webshare calls use fetch
    const context = await request.newContext();
    const viaPlaywright = JSON.parse(await (await context.get(base)).text());
    await context.dispose();
    const viaFetch = await (await fetch(base)).json();
    for (const [client, headers] of [['playwright', viaPlaywright], ['fetch', viaFetch]] as const) {
      assert.equal(headers['sentry-trace'], undefined, `${client} sent sentry-trace`);
      assert.equal(headers['baggage'], undefined, `${client} sent baggage`);
    }
  } finally {
    server.close();
    await Sentry.close(1000);
    delete process.env.SENTRY_DSN;
  }
});
