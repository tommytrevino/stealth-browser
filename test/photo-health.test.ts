// When /health/redfin calls photos down: from real /scrape traffic first, from a probe only while a site is idle.
// Redfin or Zillow down fails the page; Realtor, which arv-ai only falls back to, is reported without failing it.
//
// Run: npm test. A fake clock stands in for time.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_DOWN,
  FAILURES_DOWN,
  FIXED_PROBE_URLS,
  PHOTO_WINDOW_MS,
  PROBE_CONFIRM_MS,
  PROBE_IDLE_MS,
  PhotoHealth,
} from '../src/photo-health.js';

const MIN = 60 * 1000;
const URL_A = 'https://www.zillow.com/homedetails/a_zpid/';
const URL_B = 'https://www.zillow.com/homedetails/b_zpid/';
const NO_FIXED = { fixedUrls: {} };

function clock() {
  let t = Date.parse('2026-12-09T12:00:00Z');
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('from real traffic', () => {
  test(`zillow down after ${FAILURES_DOWN} failures in a row, and back to ok on the next success`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 30);
    for (let i = 1; i < FAILURES_DOWN; i++) h.record('zillow', URL_A, false, 0, 'Bright Data timed out');
    assert.equal(h.verdict().status, 'ok', 'one failure short');
    h.record('zillow', URL_A, false, 0, 'Bright Data timed out');
    const down = h.verdict();
    assert.equal(down.status, 'down');
    assert.match(down.reasons[0], /^zillow: the last 4 photo requests failed \(last: Bright Data timed out\)/);
    h.record('zillow', URL_A, true, 12);
    assert.equal(h.verdict().status, 'ok');
  });

  test('redfin down fails the page too', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('redfin', URL_A, false, 0, 'blocked');
    assert.equal(h.verdict().status, 'down');
  });

  test("realtor down is reported but doesn't fail the page: arv-ai only falls back to it", () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < 20; i++) h.record('redfin', URL_A, true, 25);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('realtor', URL_B, false, 0, 'timeout');
    const v = h.verdict();
    assert.equal(v.status, 'ok');
    assert.equal(v.reasons.length, 1);
    assert.match(v.reasons[0], /^realtor \(a fallback, so this doesn't fail the page\): the last 4 photo requests failed/);
    assert.equal((v.sites.realtor as any).down, true);
  });

  test('reasons that fail the page come before realtor', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('realtor', URL_B, false, 0, 'timeout');
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('zillow', URL_A, false, 0, 'blocked');
    const v = h.verdict();
    assert.equal(v.status, 'down');
    assert.match(v.reasons[0], /^zillow:/);
    assert.match(v.reasons[1], /^realtor \(a fallback/);
  });

  test('a quiet hour is not an outage: failures older than the window drop out', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.verdict().status, 'down');
    c.advance(PHOTO_WINDOW_MS + MIN);
    assert.equal(h.verdict().status, 'ok');
  });

  test('a few failures among successes are not down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < 10; i++) {
      h.record('zillow', URL_A, false, 0, 'blocked');
      h.record('zillow', URL_A, true, 20);
    }
    assert.equal(h.verdict().status, 'ok');
  });

  test(`pages loading with no photos: down only after ${EMPTY_DOWN} in a row`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 17);
    for (let i = 1; i < EMPTY_DOWN; i++) h.record('zillow', URL_A, true, 0);
    assert.equal(h.verdict().status, 'ok', 'production had at most 5 in a row');
    h.record('zillow', URL_A, true, 0);
    assert.match(h.verdict().reasons[0], /^zillow: the last 8 listing pages loaded with no photos/);
  });

  test('only the sites arv-ai reads are judged: not homes.com, not others', () => {
    assert.equal(PhotoHealth.siteOf('homes'), null);
    assert.equal(PhotoHealth.siteOf('other'), null);
    assert.equal(PhotoHealth.siteOf('realtor'), 'realtor');
  });
});

describe('the probe', () => {
  test('runs only on an idle site, on a URL that returned photos', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, false, 0, 'timeout');
    c.advance(PROBE_IDLE_MS + MIN);
    assert.equal(h.dueProbe(), null, 'no URL known to have photos yet');
    h.record('zillow', URL_A, true, 30);
    assert.equal(h.dueProbe(), null, 'traffic just now');
    c.advance(PROBE_IDLE_MS + MIN);
    assert.deepEqual(h.dueProbe(), { site: 'zillow', url: URL_A });
  });

  test('right after a deploy, with no traffic yet, each site is probed on its fixed URL', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const due = h.dueProbe();
      assert.ok(due);
      assert.equal(due.url, FIXED_PROBE_URLS[due.site]);
      seen.push(due.site);
      h.recordProbe(due.site, due.url, true, 20, null);
    }
    assert.deepEqual(seen.sort(), ['realtor', 'redfin', 'zillow']);
    assert.equal(h.dueProbe(), null, 'each passed, so the next is an hour away');
  });

  test("a fixed URL's two failures fail the page with no traffic, which the empty {} sites never could", () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    h.recordProbe('zillow', URL_A, false, 0, 'blocked');
    c.advance(PROBE_CONFIRM_MS);
    assert.deepEqual(h.dueProbe(), { site: 'zillow', url: URL_A });
    h.recordProbe('zillow', URL_A, false, 0, 'blocked');
    assert.match(h.verdict().reasons[0], /^zillow: no requests in the last hour, and 2 probes in a row failed/);
  });

  test('recent URLs come first, newest first, then the fixed one', () => {
    const c = clock();
    const fixed = 'https://www.zillow.com/homedetails/fixed_zpid/';
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: fixed } });
    h.record('zillow', URL_A, true, 10);
    h.record('zillow', URL_B, true, 10);
    c.advance(PROBE_IDLE_MS + MIN);
    const urls: string[] = [];
    for (let i = 0; i < 3; i++) {
      const due = h.dueProbe();
      assert.ok(due);
      urls.push(due.url);
      h.recordProbe('zillow', due.url, false, 0, 'blocked');
      c.advance(PROBE_CONFIRM_MS);
    }
    assert.deepEqual(urls, [URL_B, URL_A, fixed]);
  });

  test('two failed probes on an idle site are down; the second comes soon and on another URL', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 30);
    h.record('zillow', URL_B, true, 30);
    c.advance(PROBE_IDLE_MS + MIN);
    const first = h.dueProbe();
    assert.ok(first);
    h.recordProbe('zillow', first.url, false, 0, 'Bright Data timed out');
    assert.equal(h.verdict().status, 'ok', 'one failed probe');
    assert.equal(h.dueProbe(), null, 'not straight away');
    c.advance(PROBE_CONFIRM_MS);
    const second = h.dueProbe();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    h.recordProbe('zillow', second.url, false, 0, 'Bright Data timed out');
    const v = h.verdict();
    assert.equal(v.status, 'down');
    assert.match(v.reasons[0], /^zillow: no requests in the last hour, and 2 probes in a row failed/);
  });

  test('a probe page with no photos fails it; a real success clears probe failures', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 10);
    c.advance(PROBE_IDLE_MS + MIN);
    h.recordProbe('zillow', URL_A, true, 0, null);
    c.advance(PROBE_CONFIRM_MS);
    h.recordProbe('zillow', URL_A, true, 0, null);
    assert.equal(h.verdict().status, 'down');
    h.record('zillow', URL_A, true, 10);
    assert.equal(h.verdict().status, 'ok');
  });

  test('a passing probe waits an hour before the next', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('redfin', URL_A, true, 25);
    c.advance(PROBE_IDLE_MS + MIN);
    h.recordProbe('redfin', URL_A, true, 25, null);
    c.advance(PROBE_CONFIRM_MS);
    assert.equal(h.dueProbe(), null);
    c.advance(PROBE_IDLE_MS);
    assert.ok(h.dueProbe());
  });
});
