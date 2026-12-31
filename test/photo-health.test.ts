// When photo health calls a site down: per site, from real /scrape traffic first, from canaries when traffic is only
// suspect (a short failure run, a long run of pages with no photos), and from a probe only while a site is idle. Once
// down, a site stays down until a listing loads with photos. Overall photo health fails only when every
// primary source (Redfin and Zillow) is down. Realtor is reported without failing overall health.
//
// Run: npm test. A fake clock stands in for time.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_DOWN,
  EMPTY_RAW_DOWN,
  FAILURES_DOWN,
  FAILURES_RAW_DOWN,
  FAILURES_RAW_SUSPECT,
  CANARY_BACKOFF_MS,
  FIXED_PROBE_URLS,
  PHOTO_WINDOW_MS,
  PROBE_CONFIRM_MS,
  PROBE_IDLE_MS,
  PhotoHealth,
  parseProbeUrls,
} from '../src/photo-health.js';
import {
  primaryPageStatus,
  recordCanaryResult,
  recordScrapeFailure,
  recordScrapeSuccess,
  redfinPageStatus,
} from '../src/photo-record.js';

const MIN = 60 * 1000;
const URL_A = 'https://www.zillow.com/homedetails/a/1_zpid/';
const URL_B = 'https://www.zillow.com/homedetails/b/2_zpid/';
const URL_C = 'https://www.zillow.com/homedetails/c/3_zpid/';
const R_GOOD = 'https://www.redfin.com/TX/Dallas/1-Good-St-75201/home/1';
const R_PROPERTY = 'https://www.redfin.com/TX/Dallas/2-Retry-St-75201/home/2';
const R_FIXED_1 = 'https://www.redfin.com/TX/Dallas/3-Fixed-St-75201/home/3';
const R_FIXED_2 = 'https://www.redfin.com/TX/Dallas/4-Fixed-St-75201/home/4';
const NO_FIXED = { fixedUrls: {} };
// A canary that loaded with the listing's record read: it lost its photos, or its record still lists photos that
// none of which were extracted (a photo host or format change)
const LOST_PHOTOS = { photos: [], settled: true, listedPhotos: 0 };
const UNREADABLE = (listed: number) => ({ photos: [], settled: true, listedPhotos: listed });
const WITH_PHOTOS = { photos: ['https://photos.zillowstatic.com/fp/x.jpg'], settled: true, listedPhotos: 1 };

function clock() {
  let t = Date.parse('2026-12-09T12:00:00Z');
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function failUrls(n: number, prefix: string): string[] {
  return Array.from({ length: n }, (_, i) => `https://www.zillow.com/homedetails/${prefix}-${i}/${100 + i}_zpid/`);
}

describe('from real traffic', () => {
  test(`zillow down after ${FAILURES_DOWN} unique listing URLs fail, and back to ok on the next success`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 30);
    const urls = failUrls(FAILURES_DOWN, 'fail');
    for (let i = 0; i < FAILURES_DOWN - 1; i++) h.record('zillow', urls[i], false, 0, 'Bright Data timed out');
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'one failure short');
    h.record('zillow', urls[FAILURES_DOWN - 1], false, 0, 'Bright Data timed out');
    const down = h.siteVerdict('zillow');
    assert.equal(down.status, 'down');
    assert.match(down.reason ?? '', /photo requests failed \(4 listings, 4 attempts; last: Bright Data timed out\)/);
    h.record('zillow', URL_A, true, 12);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('retries of the same listing URL do not mark the site down by themselves', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < 10; i++) h.record('zillow', URL_A, false, 0, 'Bright Data timed out');
    assert.equal(h.siteVerdict('zillow').failuresInARow, 1);
    assert.equal(h.siteVerdict('zillow').failuresRawInARow, 10);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test(`${FAILURES_RAW_SUSPECT} failures on one listing ask a canary; failing canaries mark the site down`, () => {
    // Redfin answering every request with a CAPTCHA while the app retries one property
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { redfin: [R_FIXED_1, R_FIXED_2] } });
    h.record('redfin', R_GOOD, true, 20);
    for (let i = 0; i < 50; i++) h.record('redfin', R_PROPERTY, false, 0, 'HTTP 405 (CAPTCHA)');
    const waiting = h.siteVerdict('redfin');
    assert.equal(waiting.status, 'ok', 'not down on one listing alone');
    assert.equal(waiting.canary.needed, true);
    const first = h.dueCanary();
    assert.ok(first);
    h.recordCanary('redfin', first.url, false, 0, 'HTTP 405 (CAPTCHA)');
    assert.equal(h.siteVerdict('redfin').status, 'ok', 'one failed canary');
    c.advance(CANARY_BACKOFF_MS);
    const second = h.dueCanary();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    h.recordCanary('redfin', second.url, false, 0, 'HTTP 405 (CAPTCHA)');
    const down = h.siteVerdict('redfin');
    assert.equal(down.status, 'down');
    assert.match(down.reason ?? '', /photo requests failed \(1 listings, 50 attempts\), and 2 canary checks failed too/);
  });

  test('a few failures on one listing with a passing canary stay ok: the listing is broken, not the site', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_B, true, 12);
    for (let i = 0; i < 6; i++) h.record('zillow', URL_A, false, 0, 'HTTP 404');
    const canary = h.dueCanary();
    assert.deepEqual(canary, { site: 'zillow', url: URL_B });
    h.recordCanary('zillow', URL_B, true, 12, null);
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok');
    assert.match(v.reason ?? '', /but the canary listing still loads with photos/);
  });

  test(`30 consecutive failures across 3 listings mark Zillow down (raw >= ${FAILURES_RAW_DOWN})`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    const urls = [URL_A, URL_B, URL_C];
    for (let i = 0; i < 30; i++) h.record('zillow', urls[i % 3], false, 0, 'Bright Data timed out');
    const v = h.siteVerdict('zillow');
    assert.equal(v.failuresInARow, 3);
    assert.equal(v.failuresRawInARow, 30);
    assert.equal(v.status, 'down');
  });

  test('redfin down fails that site, and overall health stays ok while zillow still works', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (const url of failUrls(FAILURES_DOWN, 'redfin')) h.record('redfin', url, false, 0, 'blocked');
    h.record('zillow', URL_A, true, 20);
    assert.equal(h.siteVerdict('redfin').status, 'down');
    assert.equal(h.verdict().status, 'ok');
  });

  test('overall photo health is down only when both Redfin and Zillow are down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (const url of failUrls(FAILURES_DOWN, 'redfin')) h.record('redfin', url.replace('zillow.com/homedetails', 'redfin.com'), false, 0, 'blocked');
    for (const url of failUrls(FAILURES_DOWN, 'zillow')) h.record('zillow', url, false, 0, 'blocked');
    const v = h.verdict();
    assert.equal(v.status, 'down');
    assert.match(v.reasons[0], /every primary photo source is down/);
  });

  test("realtor down is reported but doesn't fail overall photo health: arv-ai only falls back to it", () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < 20; i++) h.record('redfin', URL_A, true, 25);
    for (const url of failUrls(FAILURES_DOWN, 'realtor')) {
      h.record('realtor', url.replace('zillow.com/homedetails', 'realtor.com/realestateandhomes-detail'), false, 0, 'timeout');
    }
    const v = h.verdict();
    assert.equal(v.status, 'ok');
    assert.equal(h.siteVerdict('realtor').status, 'down');
    assert.equal(h.siteVerdict('realtor').fallback, true);
    assert.ok(v.reasons.some((r) => /^realtor \(a fallback, so this doesn't fail overall photo health\)/.test(r)));
  });

  test('a quiet hour is not an outage: failures short of down drop out with the window', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    for (const url of failUrls(2, 'old')) h.record('zillow', url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').canary.needed, true);
    c.advance(PHOTO_WINDOW_MS + MIN);
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok');
    assert.equal(v.canary.needed, false);
    assert.equal(h.dueCanary(), null);
  });

  test('a site that went down stays down when its failures age out, until a listing loads with photos', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    for (const url of failUrls(FAILURES_DOWN, 'old')) h.record('zillow', url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    assert.equal(h.takeStatusChanges().length, 1);
    c.advance(PHOTO_WINDOW_MS + MIN);
    const held = h.siteVerdict('zillow');
    assert.equal(held.status, 'down', 'nothing has loaded with photos since');
    assert.match(held.reason ?? '', /until a listing loads with photos \(it went down when photo requests failed/);
    assert.deepEqual(h.takeStatusChanges(), [], 'no false recovery');
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_B }, 'a canary checks for recovery');
    h.recordCanary('zillow', URL_B, true, 14, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('a few failures among successes are not down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (let i = 0; i < 10; i++) {
      h.record('zillow', failUrls(1, `f${i}`)[0], false, 0, 'blocked');
      h.record('zillow', URL_A, true, 20);
    }
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('listings whose record says they have no photos never mark a site down by themselves; a long run asks a canary', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 17);
    for (let i = 0; i < EMPTY_DOWN + 4; i++) {
      h.recordNoPhotos('zillow', `https://www.zillow.com/homedetails/none-${i}/${200 + i}_zpid/`);
    }
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok');
    assert.equal(v.emptyInARow, EMPTY_DOWN + 4);
    assert.equal(v.lastHour.noPhotos, EMPTY_DOWN + 4);
    assert.equal(v.canary.needed, true);
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A });
    h.recordCanary('zillow', URL_A, true, 17, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    assert.match(h.siteVerdict('zillow').reason ?? '', /12 said the listing has none\), but the canary listing still loads with photos/);
  });

  test(`empty extraction: not down after ${EMPTY_DOWN} unique pages until two distinct canaries fail to load`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_C, true, 17);
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/empty-${i}/${300 + i}_zpid/`);
    }
    const waiting = h.siteVerdict('zillow');
    assert.equal(waiting.status, 'ok', 'canary has not failed yet');
    assert.equal(waiting.canary.needed, true);
    const first = h.dueCanary();
    assert.ok(first);
    h.recordCanary('zillow', first.url, true, 17, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'canary still has photos');
    h.recordCanary('zillow', first.url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'one failed canary listing is not enough');
    h.recordCanary('zillow', first.url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'repeat checks of the same canary URL count once');
    assert.equal(h.dueCanary(), null, 'canary retries back off after a failure');
    c.advance(CANARY_BACKOFF_MS);
    const next = h.dueCanary();
    assert.ok(next);
    assert.notEqual(next.url, first.url);
    h.recordCanary('zillow', next.url, false, 0, 'blocked');
    const down = h.siteVerdict('zillow');
    assert.equal(down.status, 'down');
    assert.match(down.reason ?? '', /canary checks failed too/);
  });

  test('cold start: one fixed canary loading with no photos is a failed check; twice 5+ minutes apart is down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/cold-${i}/${400 + i}_zpid/`);
    }
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A });
    h.recordCanary('zillow', URL_A, true, 0, 'the canary listing loaded with no photos');
    h.recordCanary('zillow', URL_A, true, 0, 'the canary listing loaded with no photos');
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok', 'two checks closer than the backoff count as one');
    assert.equal(v.canary.needed, true);
    assert.equal(h.dueCanary(), null, 'canary retries back off after a failed check');
    c.advance(CANARY_BACKOFF_MS);
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A }, 'the default URL is retried after backoff');
    h.recordCanary('zillow', URL_A, true, 0, 'the canary listing loaded with no photos');
    assert.equal(h.siteVerdict('zillow').status, 'down');
  });

  test('two canaries that load without the photos their record lists mark the site down (a host change)', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_B, true, 12);
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/lost-${i}/${500 + i}_zpid/`);
    }
    const first = h.dueCanary();
    assert.ok(first);
    recordCanaryResult(h, 'zillow', first.url, UNREADABLE(17));
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'one failed check');
    c.advance(CANARY_BACKOFF_MS);
    const second = h.dueCanary();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    recordCanaryResult(h, 'zillow', second.url, UNREADABLE(12));
    const down = h.siteVerdict('zillow');
    assert.equal(down.status, 'down');
    assert.match(down.reason ?? '', /2 canary checks failed too \(last: the canary listing's record lists 12 photos, but none were extracted\)/);
  });

  test('two canary listings that genuinely lost their photos do not mark the site down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_B, true, 12);
    for (let i = 0; i < EMPTY_DOWN; i++) {
      recordScrapeSuccess(h, 'zillow', `https://www.zillow.com/homedetails/gone-${i}/${700 + i}_zpid/`, { photos: [], settled: true });
    }
    const first = h.dueCanary();
    assert.ok(first);
    recordCanaryResult(h, 'zillow', first.url, LOST_PHOTOS);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    const second = h.dueCanary();
    assert.ok(second, 'the next candidate is checked straight away, without backoff');
    assert.notEqual(second.url, first.url);
    recordCanaryResult(h, 'zillow', second.url, LOST_PHOTOS);
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok');
    assert.equal(h.dueCanary(), null, 'no candidate is left');
    assert.match(v.reason ?? '', /no canary listing is left: every candidate's record now says it has no photos \(set PHOTO_PROBE_URL_ZILLOW/);
    // A listing loading with photos again makes it a candidate once more
    h.record('zillow', URL_A, true, 17);
    for (let i = 0; i < EMPTY_DOWN; i++) h.recordEmpty('zillow', `https://www.zillow.com/homedetails/again-${i}/${800 + i}_zpid/`);
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A });
  });

  test('a held-down site is not stuck down when its canaries are settled no-photo listings', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_B, true, 12);
    for (const url of failUrls(FAILURES_DOWN, 'held')) h.record('zillow', url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    c.advance(PHOTO_WINDOW_MS + MIN);
    assert.equal(h.siteVerdict('zillow').status, 'down', 'held after its failures age out');
    const first = h.dueCanary();
    assert.ok(first);
    recordCanaryResult(h, 'zillow', first.url, LOST_PHOTOS);
    assert.equal(h.siteVerdict('zillow').status, 'down', 'a listing with no photos proves nothing either way');
    const second = h.dueCanary();
    assert.ok(second, 'it moves on to the next candidate straight away');
    assert.notEqual(second.url, first.url);
    recordCanaryResult(h, 'zillow', second.url, WITH_PHOTOS);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('every page reading "no photos of its own" (photos moved to a new CDN host) is caught by canaries', () => {
    // A Zillow listing whose photos are all off photos.zillowstatic.com/fp/ settles with no photos, so a CDN move
    // makes every page look like a listing with none
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: FIXED_PROBE_URLS.zillow } });
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_B, true, 12);
    let checks = 0;
    for (let minute = 0; minute < 30; minute++) {
      for (let i = 0; i < 4; i++) {
        recordScrapeSuccess(h, 'zillow', `https://www.zillow.com/homedetails/cdn-${minute}-${i}/${1000 + minute * 4 + i}_zpid/`, { photos: [], settled: true });
      }
      const due = h.dueCanary();
      if (due) {
        checks++;
        recordCanaryResult(h, 'zillow', due.url, UNREADABLE(25));
      }
      c.advance(MIN);
    }
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'down');
    assert.equal(v.lastHour.noPhotos, 120);
    assert.ok(checks >= 2 && checks <= 30 / 5 + 1, `${checks} canary checks`);
  });

  test('retries of the same empty listing do not start a canary', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_B, true, 10);
    for (let i = 0; i < 14; i++) h.recordEmpty('zillow', URL_A);
    assert.equal(h.siteVerdict('zillow').emptyInARow, 1);
    assert.equal(h.siteVerdict('zillow').emptyRawInARow, 14);
    assert.equal(h.dueCanary(), null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test(`20 empty pages across 5 listings start a canary (raw >= ${EMPTY_RAW_DOWN})`, () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    h.record('zillow', URL_A, true, 17);
    const urls = failUrls(5, 'few');
    for (let i = 0; i < 20; i++) h.recordEmpty('zillow', urls[i % 5]);
    const v = h.siteVerdict('zillow');
    assert.equal(v.emptyInARow, 5);
    assert.equal(v.emptyRawInARow, 20);
    assert.equal(v.canary.needed, true);
    assert.equal(v.status, 'ok', 'canary has not failed');
    assert.ok(h.dueCanary());
  });

  test('Dec 31 incident: settled no-photo Zillow pages across 6 listings with retries stay ok', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: FIXED_PROBE_URLS.zillow } });
    h.record('redfin', 'https://www.redfin.com/TX/San-Antonio/11139-Ranger-Cavern-78254/home/48606101', true, 25);
    h.record('zillow', URL_B, true, 22);
    const listings = [
      'https://www.zillow.com/homedetails/one/11_zpid/',
      'https://www.zillow.com/homedetails/two/22_zpid/',
      'https://www.zillow.com/homedetails/three/33_zpid/',
      'https://www.zillow.com/homedetails/four/44_zpid/',
      'https://www.zillow.com/homedetails/five/55_zpid/',
      'https://www.zillow.com/homedetails/six/66_zpid/',
    ];
    // Bright Data returned 200 and the listing record was read: these listings have no photos of their own
    for (const url of listings) {
      recordScrapeSuccess(h, 'zillow', url, { photos: [], settled: true });
      recordScrapeSuccess(h, 'zillow', url, { photos: [], settled: true });
    }
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'ok');
    assert.equal(v.emptyInARow, 6);
    assert.equal(v.emptyRawInARow, 12);
    assert.equal(v.lastHour.noPhotos, 12);
    // A run this long asks one canary; a listing known to have photos still has them, so nothing is down
    const canary = h.dueCanary();
    assert.deepEqual(canary, { site: 'zillow', url: URL_B });
    h.recordCanary('zillow', URL_B, true, 22, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    assert.equal(h.siteVerdict('redfin').status, 'ok');
    assert.equal(h.verdict().status, 'ok');
  });

  test('empty extraction streak with retries still needs a passing canary', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: FIXED_PROBE_URLS.zillow } });
    h.record('zillow', URL_B, true, 22);
    const listings = failUrls(8, 'extract');
    for (const url of listings) {
      h.recordEmpty('zillow', url, 'zero listing photos');
      h.recordEmpty('zillow', url, 'zero listing photos');
    }
    assert.equal(h.siteVerdict('zillow').emptyInARow, 8);
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'must not mark down before the canary');
    const canary = h.dueCanary();
    assert.ok(canary);
    h.recordCanary('zillow', canary.url, true, 22, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('a site down from canaries stays down after its traffic ages out, while canaries keep failing', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_C, true, 17);
    for (const url of failUrls(EMPTY_DOWN, 'first')) h.recordEmpty('zillow', url);
    const first = h.dueCanary();
    assert.ok(first);
    h.recordCanary('zillow', first.url, false, 0, 'blocked');
    c.advance(CANARY_BACKOFF_MS);
    const second = h.dueCanary();
    assert.ok(second);
    h.recordCanary('zillow', second.url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    h.takeStatusChanges();
    for (let minute = 0; minute < 90; minute++) {
      c.advance(MIN);
      const due = h.dueCanary();
      if (due) h.recordCanary('zillow', due.url, false, 0, 'blocked');
      assert.equal(h.siteVerdict('zillow').status, 'down', `still down ${minute + 1} min later`);
    }
    assert.deepEqual(h.takeStatusChanges(), [], 'no false recovery');
    assert.match(h.siteVerdict('zillow').reason ?? '', /canaries still fail \(last: blocked\)/);
  });

  test('a real listing with photos clears a held site; the next streak needs fresh canaries', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    h.record('zillow', URL_A, true, 17);
    h.record('zillow', URL_C, true, 17);
    for (const url of failUrls(EMPTY_DOWN, 'first')) h.recordEmpty('zillow', url);
    h.recordCanary('zillow', h.dueCanary()!.url, false, 0, 'blocked');
    c.advance(CANARY_BACKOFF_MS);
    h.recordCanary('zillow', h.dueCanary()!.url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    h.record('zillow', URL_A, true, 17);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    for (const url of failUrls(EMPTY_DOWN, 'later')) h.recordEmpty('zillow', url);
    const later = h.siteVerdict('zillow');
    assert.equal(later.status, 'ok', 'a new streak needs a fresh canary');
    assert.equal(later.canary.needed, true);
    assert.ok(h.dueCanary());
  });

  test('only the sites arv-ai reads are judged: not homes.com, not others', () => {
    assert.equal(PhotoHealth.siteOf('homes'), null);
    assert.equal(PhotoHealth.siteOf('other'), null);
    assert.equal(PhotoHealth.siteOf('realtor'), 'realtor');
  });

  test('status changes are reported once per transition', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    assert.deepEqual(h.takeStatusChanges(), []);
    for (const url of failUrls(FAILURES_DOWN, 'chg')) h.record('zillow', url, false, 0, 'blocked');
    const down = h.takeStatusChanges();
    assert.equal(down.length, 1);
    assert.equal(down[0].site, 'zillow');
    assert.equal(down[0].to, 'down');
    assert.deepEqual(h.takeStatusChanges(), []);
  });
});

describe('server wiring', () => {
  test('recordScrapeSuccess maps settled no-photo pages onto health without marking Zillow down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    recordScrapeSuccess(h, 'zillow', URL_A, { photos: ['https://photos.zillowstatic.com/fp/a.jpg'], settled: true });
    for (let i = 0; i < 8; i++) {
      recordScrapeSuccess(h, 'zillow', `https://www.zillow.com/homedetails/n-${i}/${i}_zpid/`, { photos: [], settled: true });
    }
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    assert.equal(h.siteVerdict('zillow').lastHour.noPhotos, 8);
  });

  test('recordScrapeFailure maps empty pages onto the empty streak', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_B } });
    h.record('zillow', URL_A, true, 10);
    for (const url of failUrls(EMPTY_DOWN, 'wire')) recordScrapeFailure(h, 'zillow', url, 'no content', true);
    assert.equal(h.siteVerdict('zillow').canary.needed, true);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('recordCanaryResult: photos pass, a record with no photos is skipped, a record with photos but none read fails', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: [URL_A, URL_B, URL_C] } });
    for (const url of failUrls(EMPTY_DOWN, 'map')) h.recordEmpty('zillow', url);
    recordCanaryResult(h, 'zillow', URL_A, LOST_PHOTOS);
    assert.equal(h.siteVerdict('zillow').canary.ok, null);
    assert.match(h.siteVerdict('zillow').reason ?? '', /record says it has no photos now, so another canary listing is next/);
    recordCanaryResult(h, 'zillow', URL_B, UNREADABLE(25));
    assert.equal(h.siteVerdict('zillow').canary.ok, false);
    assert.equal(h.siteVerdict('zillow').canary.error, "the canary listing's record lists 25 photos, but none were extracted");
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    recordCanaryResult(h, 'zillow', URL_C, { photos: [], settled: false, listedPhotos: null });
    assert.equal(h.siteVerdict('zillow').canary.error, 'the canary listing loaded with no photos');
    assert.equal(h.siteVerdict('zillow').status, 'down', 'two listings failed');
    recordCanaryResult(h, 'zillow', URL_C, WITH_PHOTOS);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('/health/primary fails when Redfin or Zillow photos are down, never for Realtor', () => {
    assert.equal(primaryPageStatus('ok', 'ok'), 'ok');
    assert.equal(primaryPageStatus('ok', 'down'), 'down');
    assert.equal(primaryPageStatus('down', 'ok'), 'down');
    assert.equal(primaryPageStatus('degraded', 'ok'), 'degraded');
    assert.equal(primaryPageStatus('degraded', 'down'), 'down');
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    for (const url of failUrls(FAILURES_DOWN, 'rdc')) h.record('realtor', url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('realtor').status, 'down');
    const redfinPage = redfinPageStatus('ok', h.siteVerdict('redfin').status);
    assert.equal(primaryPageStatus(redfinPage, h.siteVerdict('zillow').status), 'ok');
  });

  test('/health/redfin ignores Zillow: Redfin stays ok when only Zillow photos are down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('redfin', 'https://www.redfin.com/TX/Austin/1-Main-St/home/1', true, 20);
    for (const url of failUrls(FAILURES_DOWN, 'z-only')) h.record('zillow', url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    assert.equal(h.siteVerdict('redfin').status, 'ok');
    assert.equal(redfinPageStatus('ok', h.siteVerdict('redfin').status), 'ok');
    assert.equal(redfinPageStatus('ok', 'down'), 'down');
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
      assert.equal(due.url, FIXED_PROBE_URLS[due.site][0]);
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
    assert.match(h.siteVerdict('zillow').reason ?? '', /no requests in the last hour, and 2 probes in a row failed/);
    assert.equal(h.verdict().status, 'ok', 'Zillow idle-probe failure alone does not take overall photos down');
  });

  test('recent URLs come first, newest first, then the fixed one', () => {
    const c = clock();
    const fixed = 'https://www.zillow.com/homedetails/fixed/9_zpid/';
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

  test('two failed probes on an idle site mark that site down; the second comes soon and on another URL', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 30);
    h.record('zillow', URL_B, true, 30);
    c.advance(PROBE_IDLE_MS + MIN);
    const first = h.dueProbe();
    assert.ok(first);
    h.recordProbe('zillow', first.url, false, 0, 'Bright Data timed out');
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'one failed probe');
    assert.equal(h.dueProbe(), null, 'not straight away');
    c.advance(PROBE_CONFIRM_MS);
    const second = h.dueProbe();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    h.recordProbe('zillow', second.url, false, 0, 'Bright Data timed out');
    const v = h.siteVerdict('zillow');
    assert.equal(v.status, 'down');
    assert.match(v.reason ?? '', /no requests in the last hour, and 2 probes in a row failed/);
  });

  test('a probe page with no photos fails it; a real success clears probe failures', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, NO_FIXED);
    h.record('zillow', URL_A, true, 10);
    c.advance(PROBE_IDLE_MS + MIN);
    h.recordProbe('zillow', URL_A, true, 0, null);
    c.advance(PROBE_CONFIRM_MS);
    h.recordProbe('zillow', URL_A, true, 0, null);
    assert.equal(h.siteVerdict('zillow').status, 'down');
    h.record('zillow', URL_A, true, 10);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('cold start: the single fixed URL failing twice 5+ minutes apart marks Zillow down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/solo-${i}/${600 + i}_zpid/`);
    }
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A });
    h.recordCanary('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    h.recordCanary('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'ok', 'two failures closer than the backoff do not count');
    c.advance(CANARY_BACKOFF_MS);
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A });
    h.recordCanary('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
  });

  test('cold start: 3 hours of canary failures mark Zillow down and respect the backoff', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/hours-${i}/${700 + i}_zpid/`);
    }
    let checks = 0;
    for (let minute = 0; minute < 180; minute++) {
      const due = h.dueCanary();
      if (due) {
        checks++;
        h.recordCanary('zillow', due.url, false, 0, 'unsettled empty');
      }
      c.advance(MIN);
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/hours-keep-a/${800}_zpid/`);
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/hours-keep-b/${801}_zpid/`);
    }
    assert.equal(h.siteVerdict('zillow').status, 'down');
    assert.ok(checks <= 180 / 5 + 1, `retried ${checks} times, more often than the 5 minute backoff`);
    assert.ok(checks >= 2);
  });

  test('a default canary loading with no photos, then another failing to load, marks the site down', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: [URL_A, URL_B] } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/retire-${i}/${900 + i}_zpid/`);
    }
    const first = h.dueCanary();
    assert.ok(first);
    h.recordCanary('zillow', first.url, true, 0, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    c.advance(CANARY_BACKOFF_MS);
    const second = h.dueCanary();
    assert.ok(second);
    assert.notEqual(second.url, first.url);
    h.recordCanary('zillow', second.url, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
  });

  test('only a canary with photos clears a canary-based down state', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/recover-${i}/${950 + i}_zpid/`);
    }
    h.recordCanary('zillow', URL_A, false, 0, 'blocked');
    c.advance(CANARY_BACKOFF_MS);
    h.recordCanary('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    c.advance(CANARY_BACKOFF_MS);
    h.recordCanary('zillow', URL_A, true, 0, null);
    assert.equal(h.siteVerdict('zillow').status, 'down', 'no photos is not a recovery');
    c.advance(CANARY_BACKOFF_MS);
    h.recordCanary('zillow', URL_A, true, 9, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
  });

  test('a successful probe adds its URL to the known-good set', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    h.recordProbe('zillow', URL_B, true, 18, null);
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/probe-good-${i}/${980 + i}_zpid/`);
    }
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_B });
  });

  test('default canary URLs start with the production-proven listings and do not invent IDs', () => {
    assert.equal(FIXED_PROBE_URLS.redfin[0], 'https://www.redfin.com/TX/San-Antonio/11139-Ranger-Cavern-78254/home/48606101');
    assert.equal(FIXED_PROBE_URLS.zillow[0], 'https://www.zillow.com/homedetails/817-S-Pioneer-Dr-Abilene-TX-79605/53299787_zpid/');
    assert.equal(FIXED_PROBE_URLS.realtor[0], 'https://www.realtor.com/realestateandhomes-detail/10706-Pharaoh-Run_San-Antonio_TX_78254_M98624-40772');
    assert.ok(FIXED_PROBE_URLS.redfin.includes('https://www.redfin.com/TX/Desoto/1519-Silver-Creek-Dr-75115/home/31911111'));
    assert.equal(FIXED_PROBE_URLS.redfin.some((url) => url.includes('/Austin/')), false);
  });

  test('a settled no-photo canary does not claim the listing still has photos', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    for (let i = 0; i < EMPTY_DOWN; i++) {
      h.recordEmpty('zillow', `https://www.zillow.com/homedetails/reason-${i}/${990 + i}_zpid/`);
    }
    h.recordCanary('zillow', URL_A, true, 0, null);
    assert.match(h.siteVerdict('zillow').reason ?? '', /the last canary check failed \(the canary listing loaded with no photos\)/);
  });

  test('probe failures from before traffic resumed do not come back when that traffic ages out', () => {
    const c = clock();
    const h = new PhotoHealth(c.now, { fixedUrls: { zillow: URL_A } });
    h.recordProbe('zillow', URL_A, false, 0, 'blocked');
    c.advance(PROBE_CONFIRM_MS);
    h.recordProbe('zillow', URL_A, false, 0, 'blocked');
    assert.equal(h.siteVerdict('zillow').status, 'down');
    // Traffic resumes, but only listings with no photos of their own: not yet proof photos work
    for (let i = 0; i < 3; i++) h.recordNoPhotos('zillow', `https://www.zillow.com/homedetails/back-${i}/${1200 + i}_zpid/`);
    assert.equal(h.siteVerdict('zillow').status, 'down');
    assert.deepEqual(h.dueCanary(), { site: 'zillow', url: URL_A }, 'a canary checks for recovery');
    h.recordCanary('zillow', URL_A, true, 15, null);
    assert.equal(h.siteVerdict('zillow').status, 'ok');
    c.advance(PHOTO_WINDOW_MS + MIN);
    const later = h.siteVerdict('zillow');
    assert.equal(later.status, 'ok', 'the old probe failures stay gone');
    assert.equal(later.reason, null);
  });

  test('PHOTO_PROBE_URL overrides accept a comma-separated list', () => {
    assert.deepEqual(parseProbeUrls(' https://a.example/1 , https://b.example/2 ', ['https://fallback.example/']), [
      'https://a.example/1',
      'https://b.example/2',
    ]);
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
