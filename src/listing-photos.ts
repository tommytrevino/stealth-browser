// Which photo URLs on a listing page are the listing's own.
//
// A listing page shows other houses as well as its own: Zillow's nearby-homes, nearby-buildings and similar-homes
// cards, its agents' headshots, and Realtor's similar-homes and rentals cards. They are served from the same CDN, in
// the same URL shape, as the listing's own photos, so a URL test cannot tell them apart; only the page's record of the
// listing can. Measured 2026-11-18 on today's pages (test/fixtures/README.md):
//
//   1519 Silver Creek Dr, Zillow, for rent    3 own photos   26 other houses' photos on the page
//   1023 E Broadway St, Zillow, for sale      0 own photos   3 agent headshots; 13 other houses once rendered
//   629 Bent Creek Dr, Zillow, for sale      39 own photos   1 agent headshot
//   1625 Deer Creek Dr, Realtor, for sale    34 own photos   60 other listings' photos in the cards
//
// Those other houses were stored as the listing's gallery and shown as it. Showing no photo is better than a
// neighbour's, so a Zillow or Realtor page yields only what its own record of the listing names, and nothing when that
// record cannot be read.

export type PhotoScope = 'listing' | 'page';

export interface PagePhotos {
  photos: string[];
  // 'listing': read from the page's own record of the listing the URL names, and nothing else on the page (Zillow,
  // Realtor). 'page': every photo URL of the site's CDN on the page (Redfin, homes.com); the caller decides which are
  // the listing's. The app accepts a Zillow or Realtor photo only from an answer that says 'listing'.
  photoScope: PhotoScope;
  // True when `photos` is the listing's whole answer even if it is empty: its record was read and holds no photo of the
  // CDN's own (a Zillow listing whose one photo is Street View). False when the page could not be read for it.
  settled: boolean;
  // How many photos the listing's own record says it has, Street View aside (Zillow's originalPhotos, Realtor's
  // photo_count); null when the page holds no such count. Settled with no photos and `listed` above 0 means the record
  // has photos the extraction could not read: what a photo host or format change looks like.
  listed: number | null;
}

export type Site = 'zillow' | 'realtor' | 'redfin' | 'homes' | 'other';

export function siteOf(url: string): Site {
  const lowercase = url.toLowerCase();
  if (lowercase.includes('redfin.com')) return 'redfin';
  if (lowercase.includes('zillow.com')) return 'zillow';
  if (lowercase.includes('realtor.com')) return 'realtor';
  if (lowercase.includes('homes.com')) return 'homes';
  return 'other';
}

const NEXT_DATA = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i;

/** The page's Next.js data, or null when it has none or it does not parse. */
export function nextData(html: string): any {
  const match = html.match(NEXT_DATA);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

// ── Zillow ──────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// __NEXT_DATA__ → props.pageProps.componentProps.gdpClientCache, a JSON string keyed by query. The entry whose
// property.zpid is the URL's zpid is the listing; its originalPhotos are its gallery, one entry a photo, each with the
// same photo at several widths (mixedSources.jpeg). On every page measured their number equals photoCount. Everything
// else on the page with an /fp/ URL is someone else: nearbyHomes, nearbyBuildings, collections (similar homes), and
// contactFormRenderData (the agents). A for-sale page renders its cards after hydration, so a browser sees still more.

const ZILLOW_FP = /^https:\/\/photos\.zillowstatic\.com\/fp\//;

export function zpidOf(url: string): string | null {
  const match = url.match(/\/(\d+)_zpid(?:[/?#]|$)/);
  return match ? match[1] : null;
}

/** The widest JPEG of one photo, if Zillow serves it from its own photo CDN (a Street View image is not). */
// A Zillow record's Street View image (Google Maps), which stands in for a listing with no photos of its own. A photo
// whose sources are anywhere else, or that has none we can read, is the listing's own.
function isStreetView(photo: any): boolean {
  const sources = Object.values(photo?.mixedSources ?? {}).flat() as any[];
  const urls = sources.map((source) => source?.url).filter((u): u is string => typeof u === 'string');
  return urls.length > 0 && urls.every((u) => u.startsWith('https://maps.googleapis.com/'));
}

function widestZillowJpeg(photo: any): string | null {
  const sources = photo?.mixedSources?.jpeg;
  if (!Array.isArray(sources)) return null;
  let best: { url: string; width: number } | null = null;
  for (const source of sources) {
    const url = source?.url;
    const width = typeof source?.width === 'number' ? source.width : 0;
    if (typeof url !== 'string' || !ZILLOW_FP.test(url)) continue;
    if (best === null || width > best.width) best = { url, width };
  }
  return best?.url ?? null;
}

/**
 * The listing's own photos, from its record on the page.
 *
 * Null when the page holds no record of the zpid in the URL that can be read: no zpid in the URL, no page data, a
 * cache that does not parse, no entry for that zpid, or no originalPhotos on it. `settled` says whether an empty list
 * is the listing's answer: only when its record lists exactly `photoCount` photos, so a record that came without its
 * gallery is not taken for a listing that has none.
 */
export function zillowListingPhotos(
  html: string,
  url: string
): { photos: string[]; settled: boolean; listed: number } | null {
  const zpid = zpidOf(url);
  if (zpid === null) return null;
  const raw = nextData(html)?.props?.pageProps?.componentProps?.gdpClientCache;
  if (typeof raw !== 'string') return null;
  let cache: unknown;
  try {
    cache = JSON.parse(raw);
  } catch {
    return null;
  }
  if (cache === null || typeof cache !== 'object') return null;

  for (const entry of Object.values(cache as Record<string, any>)) {
    const property = entry?.property;
    if (property === null || typeof property !== 'object') continue;
    if (String(property.zpid) !== zpid) continue;
    if (!Array.isArray(property.originalPhotos)) continue;
    const widest: (string | null)[] = property.originalPhotos.map(widestZillowJpeg);
    const photos = Array.from(new Set(widest.filter((u): u is string => u !== null)));
    const settled = photos.length > 0 || property.originalPhotos.length === property.photoCount;
    const listed = property.originalPhotos.filter((photo: any) => !isStreetView(photo)).length;
    return { photos, settled, listed };
  }
  return null;
}

// ── Realtor ─────────────────────────────────────────────────────────────────────────────────────────────────────────
//
// Each listing's photos share one 32-hex key in their path (`<key>l-m<photo><variant>`). The listing's key is read
// from __NEXT_DATA__ → props.pageProps.initialReduxState.propertyDetails.photos (or its augmented_gallery's
// all_photos), and a photo URL anywhere on the page counts only if it carries that key. The similar-homes and rentals
// cards are <img> tags of other keys.

const RDCPIX_URL = /https:\/\/[a-z0-9-.]+\.rdcpix\.com\/[^\s"'>\\,;`]+/g;
const RDCPIX_KEY = /\/([a-f0-9]{32})/i;

/**
 * The listing's own photo keys, from its record on the page. Empty when the record is not there.
 *
 * There used to be a fallback: the first array named `photos` anywhere in the page data. On a page without
 * propertyDetails that can be a card's, so it is gone: no record, no photos.
 */
export function realtorListingKeys(html: string): string[] {
  const details = nextData(html)?.props?.pageProps?.initialReduxState?.propertyDetails;
  if (details === null || typeof details !== 'object') return [];
  let raw: any[] = [];
  if (Array.isArray(details.photos)) {
    raw = details.photos;
  } else if (Array.isArray(details.augmented_gallery)) {
    const all = details.augmented_gallery.find((g: any) => g?.key === 'all_photos');
    if (Array.isArray(all?.photos)) raw = all.photos;
  }
  const keys = new Set<string>();
  for (const photo of raw) {
    const href = photo?.href || photo?.url;
    if (typeof href !== 'string' || !href.includes('rdcpix.com')) continue;
    const match = href.match(RDCPIX_KEY);
    if (match) keys.add(match[1].toLowerCase());
  }
  return [...keys];
}

/**
 * Whether Realtor's listing record was read, and whether an empty photo list is the listing's own answer.
 *
 * `photo_count` is on the same propertyDetails record as `photos`. A missing record is not settled: similar-homes cards
 * still carry photo URLs, and those are not this listing's. Nor is a record without `photo_count`: an empty `photos`
 * there can be a record that came without its gallery, as on Zillow, and settling it would skip the layers that could
 * still find the photos.
 */
/** The photo count on Realtor's own record of the listing, or null when the page has none. */
export function realtorListedPhotos(html: string): number | null {
  const count = nextData(html)?.props?.pageProps?.initialReduxState?.propertyDetails?.photo_count;
  return typeof count === 'number' ? count : null;
}

export function realtorListingSettled(html: string, extractedPhotos: number): boolean {
  const details = nextData(html)?.props?.pageProps?.initialReduxState?.propertyDetails;
  if (details === null || typeof details !== 'object') return false;
  if (extractedPhotos > 0) return true;
  if (details.photo_count !== 0) return false;
  const listed = Array.isArray(details.photos) ? details.photos.length : null;
  return listed === 0 || listed === null;
}

/**
 * The listing's photos among every rdcpix URL in `texts`, one per photo at its best resolution.
 *
 * The keys come from `html` alone, the page's record; the URLs may come from anywhere on the page, its scripts and its
 * <img> tags included, and count only if they carry a key.
 */
export function realtorListingPhotos(html: string, texts: readonly string[] = [html]): string[] {
  const keys = realtorListingKeys(html);
  if (keys.length === 0) return [];

  const urls = new Set<string>();
  for (const text of texts) {
    for (const url of text.replace(/\\\//g, '/').match(RDCPIX_URL) || []) {
      const key = url.match(RDCPIX_KEY)?.[1]?.toLowerCase();
      if (key !== undefined && keys.includes(key)) urls.add(url);
    }
  }

  // One photo, several resolutions: group on `<key>l-m<photo>`
  const groups = new Map<string, string[]>();
  for (const url of urls) {
    const base = url.match(/\/([a-f0-9]{32}l-m\d+)/i)?.[1];
    if (base === undefined) continue;
    const group = groups.get(base) ?? [];
    group.push(url);
    groups.set(base, group);
  }

  const best: string[] = [];
  for (const group of groups.values()) {
    const chosen =
      group.find((u) => u.includes('rd-w1280_h960.webp')) ||
      group.find((u) => u.includes('rd-w960_h720.webp')) ||
      group.find((u) => u.includes('od-w640_h480.jpg')) ||
      group.find((u) => u.includes('rd-w480_h360.webp')) ||
      group[0];
    // Every photo is served at 1280x960 at a derivable path
    best.push(chosen.includes('rd-w1280_h960.webp') ? chosen : chosen.replace(/([a-f0-9]{32}l-m\d+)(?:[^/]*)$/i, '$1rd-w1280_h960.webp'));
  }
  return best;
}

// ── Every site ──────────────────────────────────────────────────────────────────────────────────────────────────────

const REDFIN_PHOTO = /https:\/\/ssl\.cdn-redfin\.com\/photo\/[^\s"'>\\,;`]+/g;
const HOMES_URL = /https:\/\/[a-z0-9-.]*homes\.com\/[^\s"'>\\,;`]+/g;

function withoutTrackers(urls: Iterable<string>): string[] {
  return Array.from(new Set(urls)).filter((p) => !p.includes('pixel') && !p.includes('tracking'));
}

/**
 * The photos a listing page yields, read from its HTML: the fast GET, Bright Data, and the browser's own GET.
 *
 * A Zillow or Realtor page yields its listing's own photos and says so (`photoScope: 'listing'`). A Redfin or homes.com
 * page yields every photo URL of its CDN, as before; the app keeps Redfin's /bigphoto/ ones.
 */
export function photosFromHtml(html: string, url: string): PagePhotos {
  const site = siteOf(url);
  if (site === 'zillow') {
    const own = zillowListingPhotos(html, url);
    return { photos: own?.photos ?? [], photoScope: 'listing', settled: own?.settled ?? false, listed: own?.listed ?? null };
  }
  if (site === 'realtor') {
    const photos = realtorListingPhotos(html);
    return {
      photos,
      photoScope: 'listing',
      settled: realtorListingSettled(html, photos.length),
      listed: realtorListedPhotos(html),
    };
  }
  const normalized = html.replace(/\\\//g, '/');
  return {
    photos: withoutTrackers([...(normalized.match(REDFIN_PHOTO) || []), ...(normalized.match(HOMES_URL) || [])]),
    photoScope: 'page',
    settled: false,
    listed: null,
  };
}

/**
 * The photos a page rendered in the browser yields: its HTML, its scripts' text and its <img> sources.
 *
 * On Zillow the scripts and images are other houses as often as this one (a for-sale page's cards are rendered here and
 * nowhere else), so only the listing's record in the HTML is read. On Realtor every source is read and only the
 * listing's key kept. On Redfin, as before, every Redfin photo URL in any of them.
 */
export function photosFromRenderedPage(
  url: string,
  html: string,
  scriptTexts: readonly string[],
  imgs: readonly string[],
): PagePhotos {
  const site = siteOf(url);
  if (site === 'zillow') return photosFromHtml(html, url);
  if (site === 'realtor') {
    const photos = realtorListingPhotos(html, [html, ...scriptTexts, ...imgs]);
    return {
      photos,
      photoScope: 'listing',
      settled: realtorListingSettled(html, photos.length),
      listed: realtorListedPhotos(html),
    };
  }
  const fromHtml = photosFromHtml(html, url);
  const scripts = scriptTexts.join('\n').replace(/\\\//g, '/');
  const photos = [
    ...(scripts.match(REDFIN_PHOTO) || []),
    ...imgs.filter((src) => typeof src === 'string' && src.includes('ssl.cdn-redfin.com')),
    ...fromHtml.photos,
  ];
  return { photos: withoutTrackers(photos), photoScope: 'page', settled: false, listed: null };
}
