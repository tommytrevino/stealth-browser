// What a listing page yields, on today's real page shapes (test/fixtures/README.md).
//
// Run: npm test. Each fixture carries other houses' photos in the URL shape of the listing's own; the first assertion
// of each test is a control that they are there, so a pass means they were refused rather than absent.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextData, photosFromHtml, photosFromRenderedPage } from '../src/listing-photos.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const SILVER_CREEK = 'https://www.zillow.com/homedetails/1519-Silver-Creek-Dr-Desoto-TX-75115/26981141_zpid/';
const BENT_CREEK = 'https://www.zillow.com/homedetails/629-Bent-Creek-Dr-Desoto-TX-75115/26981012_zpid/';
const BROADWAY = 'https://www.zillow.com/homedetails/1023-E-Broadway-St-Gainesville-TX-76240/87244941_zpid/';
const DEER_CREEK = 'https://www.realtor.com/realestateandhomes-detail/1625-Deer-Creek-Dr_Desoto_TX_75115_M77328-35468';

// The listing's own, read off the page by eye and by its photoCount on 2026-11-18
const SILVER_CREEK_OWN = [
  '0877ab414728b572226efb51f2c19774',
  '49621b0c4cd8cb99ed64333b2b67464f',
  'd21493503bd8db20a892eaaf342095f9',
];
const DEER_CREEK_KEY = 'b0db8432bea099812bd630c034698763';

const FP_ID = /\/fp\/([0-9a-f]{32})/;
const fpIds = (urls: readonly string[]) => urls.map((u) => u.match(FP_ID)?.[1]);
/** Every Zillow photo id anywhere in a text: what the regex this module replaced kept. */
const allFpIds = (text: string) => new Set([...text.replace(/\\\//g, '/').matchAll(/photos\.zillowstatic\.com\/fp\/([0-9a-f]{32})/g)].map((m) => m[1]));

const RDC_KEY = /rdcpix\.com\/([a-f0-9]{32})/i;
const rdcKeys = (text: string) => new Set([...text.matchAll(/rdcpix\.com\/([a-f0-9]{32})/gi)].map((m) => m[1].toLowerCase()));

/** The text of every <script>, as the browser path reads it. */
const scriptsOf = (html: string) => [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
/** The src of every <img>, as `document.images` gives it. */
const imgsOf = (html: string) => [...html.matchAll(/<img[^>]*\ssrc="([^"]+)"/gi)].map((m) => m[1]);

/** The page with its __NEXT_DATA__ changed by `edit`. */
function withNextData(html: string, edit: (data: any) => void): string {
  const data = nextData(html);
  edit(data);
  return html.replace(/(<script id="__NEXT_DATA__"[^>]*>)[\s\S]*?(<\/script>)/, (_m, open, close) => `${open}${JSON.stringify(data)}${close}`);
}

/** The Zillow page with its listing's record changed by `edit`. */
function withZillowProperty(html: string, edit: (property: any) => void): string {
  return withNextData(html, (data) => {
    const props = data.props.pageProps.componentProps;
    const cache = JSON.parse(props.gdpClientCache);
    for (const entry of Object.values(cache) as any[]) edit(entry.property);
    props.gdpClientCache = JSON.stringify(cache);
  });
}

describe("Zillow: the listing's own photos, from its record", () => {
  test('a for-rent page: its 3 photos, and none of the 26 other houses on it', () => {
    const html = fixture('zillow-for-rent.html');
    assert.equal(allFpIds(html).size, 29);

    const page = photosFromHtml(html, SILVER_CREEK);
    assert.deepEqual(fpIds(page.photos), SILVER_CREEK_OWN);
    assert.equal(page.photoScope, 'listing');
    assert.equal(page.settled, true);
  });

  test('each photo once, at its widest JPEG', () => {
    const page = photosFromHtml(fixture('zillow-for-rent.html'), SILVER_CREEK);
    for (const url of page.photos) assert.match(url, /^https:\/\/photos\.zillowstatic\.com\/fp\/[0-9a-f]{32}-uncropped_scaled_within_1536_1152\.jpg$/);
  });

  test('a for-sale page: its 39 photos, as many as its photoCount, and not the agent', () => {
    const html = fixture('zillow-for-sale.html');
    const agent = '0000000000000000000000000000a9e4';
    assert.equal(allFpIds(html).size, 40);
    assert.ok(allFpIds(html).has(agent));

    const page = photosFromHtml(html, BENT_CREEK);
    assert.equal(page.photos.length, 39);
    assert.equal(new Set(fpIds(page.photos)).size, 39);
    assert.ok(!fpIds(page.photos).includes(agent));
    assert.equal(fpIds(page.photos)[0], '6fd834b587200c94aca611f5613c973f');
  });

  test("a listing whose one photo is Street View: no photos, and that is the listing's answer", () => {
    const html = fixture('zillow-for-sale-street-view-only.html');
    assert.equal(allFpIds(html).size, 2);

    const page = photosFromHtml(html, BROADWAY);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, true);
    assert.equal(page.photoScope, 'listing');
    assert.equal(page.listed, 0, 'its record lists Street View, which is not a photo of its own');
  });

  test('a photo host change: no photos and settled, but the record still lists its photos', () => {
    const html = fixture('zillow-for-rent.html');
    const before = photosFromHtml(html, SILVER_CREEK);
    assert.equal(before.photos.length, 3);
    assert.equal(before.listed, 3);
    const moved = photosFromHtml(html.replaceAll('photos.zillowstatic.com/fp/', 'photos.zillowstatic.com/v2/'), SILVER_CREEK);
    assert.deepEqual(moved.photos, []);
    assert.equal(moved.settled, true, 'settled, so a page alone reads like a listing with none');
    assert.equal(moved.listed, 3, 'but the record still lists 3 photos: a canary on it fails');
  });

  test('a URL whose zpid the page holds no record of: nothing, and not settled', () => {
    const page = photosFromHtml(fixture('zillow-for-rent.html'), BENT_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false);
  });

  test('a URL with no zpid: nothing, and not settled', () => {
    const page = photosFromHtml(fixture('zillow-for-rent.html'), 'https://www.zillow.com/homedetails/1519-Silver-Creek-Dr-Desoto-TX-75115/');
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false);
  });

  test('a record that came without its gallery is not taken for a listing with none', () => {
    const html = withZillowProperty(fixture('zillow-for-rent.html'), (property) => {
      property.originalPhotos = [];
    });
    const page = photosFromHtml(html, SILVER_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false);
  });

  test('a record that does not list its photos: nothing, and not settled', () => {
    const html = withZillowProperty(fixture('zillow-for-rent.html'), (property) => {
      delete property.originalPhotos;
    });
    const page = photosFromHtml(html, SILVER_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false);
  });

  test('a page without its data: nothing, and not settled', () => {
    const html = fixture('zillow-for-rent.html').replace(/<script id="__NEXT_DATA__"[\s\S]*?<\/script>/, '');
    assert.equal(allFpIds(html).size > 0, true);
    const page = photosFromHtml(html, SILVER_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false);
  });
});

describe('Zillow in a browser: only the record is read', () => {
  test("the rendered page's 13 other houses and 2 agents are not the listing's", () => {
    const html = fixture('zillow-for-sale-street-view-only.html');
    const imgs: string[] = JSON.parse(fixture('zillow-for-sale-street-view-only.rendered-images.json'));
    assert.equal(allFpIds(imgs.join('\n')).size, 15);

    const page = photosFromRenderedPage(BROADWAY, html, scriptsOf(html), imgs);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, true);
  });

  test("a for-rent page's scripts and images: its 3 photos only", () => {
    const html = fixture('zillow-for-rent.html');
    const scripts = scriptsOf(html);
    const imgs = [...allFpIds(html)].map((id) => `https://photos.zillowstatic.com/fp/${id}-p_e.jpg`);

    const page = photosFromRenderedPage(SILVER_CREEK, html, scripts, imgs);
    assert.deepEqual(fpIds(page.photos), SILVER_CREEK_OWN);
    assert.equal(page.photoScope, 'listing');
  });
});

describe("Realtor: only the listing's photo key", () => {
  // The page holds 65 photo keys: the listing's and 64 others', 60 of them in the URL shape the app keeps
  test('from the HTML: its 34 photos, none of the 64 other listings in its cards', () => {
    const html = fixture('realtor-for-sale.html');
    assert.equal(rdcKeys(html).size, 65);

    const page = photosFromHtml(html, DEER_CREEK);
    assert.equal(page.photos.length, 34);
    for (const url of page.photos) {
      assert.equal(url.match(RDC_KEY)?.[1], DEER_CREEK_KEY);
      assert.match(url, /l-m\d+rd-w1280_h960\.webp$/);
    }
    assert.equal(page.photoScope, 'listing');
  });

  test('in a browser, from its scripts and every <img>: the same 34, none of the cards', () => {
    const html = fixture('realtor-for-sale.html');
    const imgs = imgsOf(html);
    assert.equal(rdcKeys(imgs.join('\n')).size, 65);

    const page = photosFromRenderedPage(DEER_CREEK, html, scriptsOf(html), imgs);
    assert.deepEqual(page.photos, photosFromHtml(html, DEER_CREEK).photos);
    assert.deepEqual(rdcKeys(page.photos.join('\n')), new Set([DEER_CREEK_KEY]));
  });

  test("a page without the listing's record: nothing, whatever other photos its data holds", () => {
    const html = withNextData(fixture('realtor-for-sale.html'), (data) => {
      const state = data.props.pageProps.initialReduxState;
      state.similarHomes = state.propertyDetails;
      delete state.propertyDetails;
    });
    assert.deepEqual(photosFromHtml(html, DEER_CREEK).photos, []);
    assert.equal(photosFromHtml(html, DEER_CREEK).settled, false);
    assert.deepEqual(photosFromRenderedPage(DEER_CREEK, html, scriptsOf(html), imgsOf(html)).photos, []);
  });

  test("a listing whose record says photo_count 0: no photos, and that is the listing's answer", () => {
    const html = withNextData(fixture('realtor-for-sale.html'), (data) => {
      const details = data.props.pageProps.initialReduxState.propertyDetails;
      details.photos = [];
      details.photo_count = 0;
      details.augmented_gallery = [];
    });
    const page = photosFromHtml(html, DEER_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, true);
    assert.equal(page.listed, 0);
  });

  test('a record with an empty photo list and no photo_count is not settled: its gallery may come later', () => {
    const html = withNextData(fixture('realtor-for-sale.html'), (data) => {
      const details = data.props.pageProps.initialReduxState.propertyDetails;
      details.photos = [];
      delete details.photo_count;
      details.augmented_gallery = [];
    });
    const page = photosFromHtml(html, DEER_CREEK);
    assert.deepEqual(page.photos, []);
    assert.equal(page.settled, false, 'so the next layer still runs');
    assert.equal(page.listed, null);
    assert.equal(photosFromRenderedPage(DEER_CREEK, html, [], []).settled, false);
  });
});

describe('Redfin: every Redfin photo URL on the page, as before', () => {
  const REDFIN = 'https://www.redfin.com/TX/Desoto/1519-Silver-Creek-Dr-75115/home/31911111';
  const BIG = 'https://ssl.cdn-redfin.com/photo/90/bigphoto/707/13391701_0.jpg';
  const CAROUSEL = 'https://ssl.cdn-redfin.com/photo/90/bcsphoto/537/genBcs.21246537_4.jpg';
  const ZILLOW = 'https://photos.zillowstatic.com/fp/0877ab414728b572226efb51f2c19774-p_e.jpg';
  const html = `<img src="${BIG}"><img src="${CAROUSEL}"><img src="${ZILLOW}"><script>{"u":"${BIG.replace(/\//g, '\\/')}"}</script>`;

  test("the page's Redfin photos, its carousel included, for the app to sort; another site's are not Redfin's", () => {
    const page = photosFromHtml(html, REDFIN);
    assert.deepEqual(page.photos, [BIG, CAROUSEL]);
    assert.equal(page.photoScope, 'page');
    assert.equal(page.settled, false);
  });

  test('in a browser, the same', () => {
    const page = photosFromRenderedPage(REDFIN, html, scriptsOf(html), imgsOf(html));
    assert.deepEqual(new Set(page.photos), new Set([BIG, CAROUSEL]));
    assert.equal(page.photoScope, 'page');
  });
});
