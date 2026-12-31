// Map a /scrape result onto photo-health, and decide /health/redfin (Redfin only) and /health/primary (Redfin and Zillow).
import type { PhotoHealth, PhotoSite } from './photo-health.js';

export function recordScrapeSuccess(
  health: PhotoHealth,
  site: PhotoSite,
  url: string,
  result: { photos: readonly string[]; settled: boolean }
): void {
  if (result.photos.length === 0 && result.settled) health.recordNoPhotos(site, url);
  else if (result.photos.length === 0) health.recordEmpty(site, url, 'the page loaded with no listing photos');
  else health.record(site, url, true, result.photos.length);
}

/**
 * A canary's scrape. Photos pass. A settled empty page whose own record says the listing has no photos (Street View
 * aside) is skipped: the listing lost them. Any other empty page fails, including a settled one whose record still lists
 * photos: that is what a photo host or format change looks like, on every Zillow page at once.
 */
export function recordCanaryResult(
  health: PhotoHealth,
  site: PhotoSite,
  url: string,
  result: { photos: readonly string[]; settled: boolean; listedPhotos: number | null }
): void {
  if (result.photos.length > 0) return health.recordCanary(site, url, true, result.photos.length, null);
  if (result.settled && result.listedPhotos === 0) {
    return health.skipCanary(site, url, "the canary listing's own record says it has no photos now");
  }
  const why =
    result.settled && result.listedPhotos !== null
      ? `the canary listing's record lists ${result.listedPhotos} photos, but none were extracted`
      : 'the canary listing loaded with no photos';
  health.recordCanary(site, url, true, 0, why);
}

export function recordScrapeFailure(
  health: PhotoHealth,
  site: PhotoSite,
  url: string,
  detail: string | null,
  emptyPage: boolean
): void {
  if (emptyPage) health.recordEmpty(site, url, detail);
  else health.record(site, url, false, 0, detail);
}

/** /health/redfin is Redfin searches plus Redfin listing photos. Zillow and Realtor are ignored. */
export function redfinPageStatus(
  actives: 'ok' | 'down' | 'degraded',
  redfinPhotos: 'ok' | 'down'
): 'ok' | 'down' | 'degraded' {
  if (actives === 'down' || redfinPhotos === 'down') return 'down';
  return actives;
}

/**
 * /health/primary, for the one uptime monitor: down when the Redfin page is down or Zillow listing photos are down,
 * degraded when only the Redfin page is degraded. Realtor is a fallback and never fails it.
 */
export function primaryPageStatus(
  redfinPage: 'ok' | 'down' | 'degraded',
  zillowPhotos: 'ok' | 'down'
): 'ok' | 'down' | 'degraded' {
  if (redfinPage === 'down' || zillowPhotos === 'down') return 'down';
  return redfinPage;
}
