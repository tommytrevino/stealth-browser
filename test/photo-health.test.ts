// When /health/redfin calls photos down: from real /scrape traffic first, from a probe only while a site is idle.
//
// Run: npm test. A fake clock stands in for time.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_DOWN,
  FAILURES_DOWN,
  PHOTO_WINDOW_MS,
  PROBE_CONFIRM_MS,
  PROBE_IDLE_MS,
  PhotoHealth,
} from '../src/photo-health.js';

const MIN = 60 * 1000;
const URL_A = 'https://www.realtor.com/realestateandhomes-detail/a';
const URL_B = 'https://www.realtor.com/realestateandhomes-detail/b';

function clock() {
  let t = Date.parse('2026-12-09T12:00:00Z');
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('from real traffic', () => {
  test(`down after ${FAILURES_DOWN} failures in a row, and back to ok on the next success`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('realtor', URL_A, true, 30);
    for (let i = 1; i < FAILURES_DOWN; i++) h.record('realtor', URL_A, false, 0, 'Bright Data timed out');
    assert.equal(h.verdict().status, 'ok', 'one failure short');
    h.record('realtor', URL_A, false, 0, 'Bright Data timed out');
    const down = h.verdict();
    assert.equal(down.status, 'down');
    assert.match(down.reasons[0], /^realtor: the last 4 photo requests failed \(last: Bright Data timed out\)/);
    h.record('realtor', URL_A, true, 12);
    assert.equal(h.verdict().status, 'ok');
  });

  test('a quiet hour is not an outage: failures older than the window drop out', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.verdict().status, 'down');
    c.advance(PHOTO_WINDOW_MS + MIN);
    assert.equal(h.verdict().status, 'ok');
  });

  test('a few failures among successes are not down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    for (let i = 0; i < 10; i++) {
      h.record('zillow', URL_A, false, 0, 'blocked');
      h.record('zillow', URL_A, true, 20);
    }
    assert.equal(h.verdict().status, 'ok');
  });

  test('each site is judged on its own', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    for (let i = 0; i < 20; i++) h.record('redfin', URL_A, true, 25);
    for (let i = 0; i < FAILURES_DOWN; i++) h.record('realtor', URL_B, false, 0, 'timeout');
    const v = h.verdict();
    assert.equal(v.status, 'down');
    assert.equal(v.reasons.length, 1);
    assert.match(v.reasons[0], /^realtor:/);
  });

  test(`pages loading with no photos: down only after ${EMPTY_DOWN} in a row`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('zillow', URL_A, true, 17);
    for (let i = 1; i < EMPTY_DOWN; i++) h.record('zillow', URL_A, true, 0);
    assert.equal(h.verdict().status, 'ok', 'production had at most 5 in a row');
    h.record('zillow', URL_A, true, 0);
    assert.match(h.verdict().reasons[0], /^zillow: the last 8 listing pages loaded with no photos/);
  });

  test('sites arv-ai does not use are not judged', () => {
    assert.equal(PhotoHealth.siteOf('other'), null);
    assert.equal(PhotoHealth.siteOf('realtor'), 'realtor');
  });
});

describe('the probe', () => {
  test('runs only on an idle site, on a URL that returned photos', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('realtor', URL_A, false, 0, 'timeout');
    c.advance(PROBE_IDLE_MS + MIN);
    assert.equal(h.dueProbe(), null, 'no URL known to have photos yet');
    h.record('realtor', URL_A, true, 30);
    assert.equal(h.dueProbe(), null, 'traffic just now');
    c.advance(PROBE_IDLE_MS + MIN);
    assert.deepEqual(h.dueProbe(), { site: 'realtor', url: URL_A });
  });

  test('two failed probes on an idle site are down; the second comes soon and on another URL', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('realtor', URL_A, true, 30);
    h.record('realtor', URL_B, true, 30);
    c.advance(PROBE_IDLE_MS + MIN);
    const first = h.dueProbe();
    assert.ok(first);
    h.recordProbe('realtor', false, 0, 'Bright Data timed out');
    assert.equal(h.verdict().status, 'ok', 'one failed probe');
    assert.equal(h.dueProbe(), null, 'not straight away');
    c.advance(PROBE_CONFIRM_MS);
    const second = h.dueProbe();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    h.recordProbe('realtor', false, 0, 'Bright Data timed out');
    const v = h.verdict();
    assert.equal(v.status, 'down');
    assert.match(v.reasons[0], /^realtor: no requests in the last hour, and 2 probes in a row failed/);
  });

  test('a probe page with no photos fails it; a real success clears probe failures', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('zillow', URL_A, true, 10);
    c.advance(PROBE_IDLE_MS + MIN);
    h.recordProbe('zillow', true, 0, null);
    c.advance(PROBE_CONFIRM_MS);
    h.recordProbe('zillow', true, 0, null);
    assert.equal(h.verdict().status, 'down');
    h.record('zillow', URL_A, true, 10);
    assert.equal(h.verdict().status, 'ok');
  });

  test('a passing probe waits an hour before the next', () => {
    const c = clock();
    const h = new PhotoHealth(c.now);
    h.record('redfin', URL_A, true, 25);
    c.advance(PROBE_IDLE_MS + MIN);
    h.recordProbe('redfin', true, 25, null);
    c.advance(PROBE_CONFIRM_MS);
    assert.equal(h.dueProbe(), null);
    c.advance(PROBE_IDLE_MS);
    assert.ok(h.dueProbe());
  });
});
